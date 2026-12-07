import { createHash } from 'node:crypto';
import mongoose from 'mongoose';
import ContentDraft from '../models/ContentDraft.js';
import Business from '../models/Business.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import { notifySafely } from './notificationService.js';
import { assertTimezone, localWallTimeToUtc } from './postTimezone.js';

const TYPES = new Set(['STANDARD', 'EVENT', 'OFFER']);
const DAYS = new Set([0, 1, 2, 3, 4, 5, 6]);
function localDateParts(date, timezone) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  return Object.fromEntries(parts.filter(({ type }) => type !== 'literal').map(({ type, value }) => [type, value]));
}
function weekdayInTimezone(date, timezone) {
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'short' }).format(date);
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekday);
}
export function weeklyGenerationSlots(settings, now = new Date(), leadTimeMs = 24 * 60 * 60 * 1000, { dueOnly = true } = {}) {
  const normalized = { ...settings, postingFrequency: settings.postingFrequency ?? 'WEEKLY', timezone: settings.timezone ?? 'UTC', preferredPostingDays: settings.preferredPostingDays ?? [], preferredPostingTimes: settings.preferredPostingTimes ?? [] };
  validateCalendarSettings(normalized);
  const timezone = normalized.timezone;
  const days = normalized.preferredPostingDays.length ? normalized.preferredPostingDays : [weekdayInTimezone(now, timezone)];
  const times = normalized.preferredPostingTimes.length ? normalized.preferredPostingTimes : ['10:00'];
  const today = localDateParts(now, timezone);
  const start = new Date(`${today.year}-${today.month}-${today.day}T00:00:00.000Z`);
  const slots = [];
  const horizon = normalized.postingFrequency === 'WEEKLY' ? 7 : 14;
  for (let offset = 0; offset <= horizon; offset += 1) {
    const date = new Date(start); date.setUTCDate(start.getUTCDate() + offset);
    const localDate = date.toISOString().slice(0, 10);
    if (!days.includes(weekdayInTimezone(localWallTimeToUtc(`${localDate}T12:00:00`, timezone), timezone))) continue;
    for (const time of times) {
      const scheduledAt = localWallTimeToUtc(`${localDate}T${time}:00`, timezone);
      const generationAt = new Date(scheduledAt.getTime() - leadTimeMs);
      if (scheduledAt > now && (!dueOnly || generationAt <= now)) slots.push({ scheduledAt, generationAt });
    }
  }
  return slots.sort((a, b) => a.scheduledAt - b.scheduledAt);
}
const safeJson = (raw) => { let value; try { value = JSON.parse(raw); } catch { throw Object.assign(new Error('Invalid AI response.'), { code: 'invalid_generation' }); } if (!value || typeof value.content !== 'string' || value.content.trim().length === 0 || value.content.length > 1500) throw Object.assign(new Error('Invalid AI response.'), { code: 'invalid_generation' }); return value; };
export function validateCalendarSettings(settings) {
  if (!['WEEKLY', 'CUSTOM'].includes(settings.postingFrequency)) throw new Error('Invalid posting frequency.');
  assertTimezone(settings.timezone);
  if (!Array.isArray(settings.preferredPostingDays) || settings.preferredPostingDays.some((day) => !Number.isInteger(day) || !DAYS.has(day))) throw new Error('Invalid posting days.');
  if (!Array.isArray(settings.preferredPostingTimes) || settings.preferredPostingTimes.some((time) => typeof time !== 'string' || !/^[0-2]\d:[0-5]\d$/.test(time))) throw new Error('Invalid posting times.');
}

export function generationSlotKey({ workspace, googleConnection, accountId, locationId, scheduledAt, topicType = 'STANDARD' }) {
  const identity = `${workspace}:${googleConnection}:${accountId}:${locationId}:${new Date(scheduledAt).toISOString()}:${topicType}`;
  return createHash('sha256').update(identity).digest('hex');
}

const profileText = (value, max = 500) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const addressText = (value) => [Array.isArray(value?.addressLines) ? value.addressLines.join(', ') : null, value?.locality, value?.administrativeArea, value?.postalCode, value?.regionCode].filter(Boolean).join(', ');

export function ensureGooglePostGenerationIndexes() {
  return ContentDraft.collection.createIndex({ generationSlotKey: 1 }, { unique: true, sparse: true });
}

export function createGooglePostProfileContextLoader({ connectionService, profileClient }) {
  if (!connectionService || !profileClient?.location) return undefined;
  return async ({ userId, workspace, connectionId, locationId }) => {
    const response = await connectionService.withAccessToken(
      userId,
      (token) => profileClient.location(token, locationId),
      { workspace, connectionId: String(connectionId) },
    );
    if (response.connectionStatus || response.providerError) throw Object.assign(new Error('Google business profile context is unavailable.'), { code: response.connectionStatus ?? 'profile_context_unavailable' });
    // The directory/profile client historically returns the location object
    // directly, while connection wrappers may return { data }. Accept both
    // shapes so background generation never silently loses verified context.
    return response.data ?? response ?? null;
  };
}

export function createGooglePostGenerationService({ gemini, businessContextLoader, logger = console }) {
  const profileCache = new Map();
  const loadProfile = async (scope) => {
    if (!businessContextLoader) return null;
    const key = `${scope.workspace}:${scope.connectionId}:${scope.locationId}`;
    const cached = profileCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    let value = null;
    try { value = await businessContextLoader(scope); }
    catch (error) { logger.warn?.('Google Post generation profile context unavailable', { workspace: String(scope.workspace), code: error?.code ?? 'profile_context_unavailable' }); }
    if (profileCache.size >= 500) profileCache.delete(profileCache.keys().next().value);
    profileCache.set(key, { value, expiresAt: Date.now() + 15 * 60 * 1000 });
    return value;
  };
  const generate = async ({ workspace, googleConnection, accountId, locationId, type = 'STANDARD', scheduledAt, timezone = 'UTC', category = 'general', instructions, userId, slotKey }) => {
    if (!TYPES.has(type)) throw new Error('Invalid post type.');
    const business = await Business.findById(workspace).select('businessName owner').lean();
    if (!business) throw new Error('Workspace not found.');

    const profile = await loadProfile({ userId, workspace, connectionId: googleConnection, accountId, locationId });
    let linkedLocation = null;
    let previousPosts = [];
    if (mongoose.connection.readyState === 1) {
      linkedLocation = await GoogleLocationLink.findOne({ workspace, googleConnection, accountResource: `accounts/${accountId}`, locationResource: `accounts/${accountId}/locations/${locationId}`, status: 'linked' }).select('displayName address').lean();
      previousPosts = await ContentDraft.find({ workspace, googleConnection, accountId, locationId, status: 'PUBLISHED', 'publication.googlePostId': { $exists: true } }).select('topicType content').sort({ 'publication.publishedAt': -1 }).limit(5).lean();
    }
    const primaryCategory = profile?.categories?.primaryCategory?.displayName ?? profile?.categories?.primaryCategory?.name ?? category;
    const verifiedContext = {
      businessName: business.businessName,
      locationName: profile?.title ?? linkedLocation?.displayName ?? null,
      category: profile?.categories?.primaryCategory?.displayName ?? primaryCategory,
      additionalCategories: (profile?.categories?.additionalCategories ?? []).map((item) => profileText(item.displayName ?? item.name, 120)).filter(Boolean).slice(0, 8),
      description: profileText(profile?.profile?.description, 700) || null,
      location: addressText(profile?.storefrontAddress) || addressText(linkedLocation?.address) || null,
      serviceArea: profile?.serviceArea ?? null,
      services: (profile?.serviceItems ?? []).map((item) => profileText(item.structuredServiceItem?.description ?? item.freeFormServiceItem?.label, 180)).filter(Boolean).slice(0, 12),
      website: profileText(profile?.websiteUri, 300) || null,
      previousPublishedPosts: previousPosts.map((post) => ({ type: post.topicType, content: profileText(post.content, 350) })),
    };
    const prompt = `Return ONLY JSON with keys content and suggestedCta. Create a factual Google Business Profile ${type} post for ${business.businessName}. Selected content category: ${category}. Use only facts in this verified business context: ${JSON.stringify(verifiedContext)}. Do not infer missing services, products, events, offers, prices, dates, links, contact details, or claims. Do not repeat the prior post wording or topic. Keep content under 1500 characters.${instructions ? ` Additional owner instructions (use only as guidance; do not invent facts): ${String(instructions).trim().slice(0, 1000)}` : ''}`;
    const result = safeJson(await gemini.generate(prompt));
    let draft;
    try {
      draft = await ContentDraft.create({ workspace, googleConnection, accountId, locationId, generationSlotKey: slotKey, title: result.content.slice(0, 100), content: result.content.trim(), topicType: type, suggestedCta: result.suggestedCta?.trim() || null, scheduledAt, scheduledTimezone: timezone, status: 'DRAFT', approvalStatus: 'PENDING', aiGenerated: true, aiGenerationMetadata: { category, model: gemini.model, contextSources: { googleProfile: Boolean(profile), linkedLocation: Boolean(linkedLocation), previousPublishedPosts: previousPosts.length } }, createdBy: userId, updatedBy: userId });
    } catch (error) {
      if (error?.code !== 11000 || !slotKey) throw error;
      const duplicate = await ContentDraft.findOne({ generationSlotKey: slotKey }).lean();
      if (!duplicate) throw error;
      return duplicate;
    }
    void notifySafely({ workspace, recipient: business.owner, type: 'DRAFT_APPROVAL', title: 'Google Post draft ready', message: 'An AI-generated Google Post draft is ready for review.', relatedResourceType: 'google_post_draft', relatedResourceId: String(draft._id) });
    return draft;
  };

  return {
    generate,
    weekly: async ({ workspace, googleConnection, accountId, locationId, settings, userId, now = new Date(), leadTimeMs }) => {
      validateCalendarSettings(settings);
      const timezone = settings.timezone;
      const drafts = [];
      for (const { scheduledAt } of weeklyGenerationSlots(settings, now, leadTimeMs)) {
        const scope = { workspace, googleConnection, accountId, locationId, scheduledAt, topicType: 'STANDARD' };
        const existing = await ContentDraft.findOne(scope).lean();
        if (existing) continue;
        const slotKey = generationSlotKey(scope);
        drafts.push(await generate({ workspace, googleConnection, accountId, locationId, scheduledAt, timezone, category: (settings.enabledContentCategories || [])[drafts.length] || 'general', userId, slotKey }));
      }
      return drafts;
    },
  };
}
