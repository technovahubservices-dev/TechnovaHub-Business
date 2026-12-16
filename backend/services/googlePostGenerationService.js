import { createHash } from 'node:crypto';
import mongoose from 'mongoose';
import ContentDraft from '../models/ContentDraft.js';
import Business from '../models/Business.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import { notifySafely } from './notificationService.js';
import { assertTimezone, localWallTimeToUtc } from './postTimezone.js';
import { fetchMonthlyKeywords, previousCompletedMonth, reportPeriod } from './monthlyAnalyticsReportService.js';
import { googlePerformanceClient } from './googlePerformanceClient.js';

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
const keywordCacheTtlMs = 15 * 60 * 1000;
const keywordStopWords = new Set(['a', 'an', 'and', 'at', 'for', 'in', 'me', 'near', 'of', 'on', 'the', 'to', 'with']);

function keywordTokens(value) {
  return String(value ?? '').toLocaleLowerCase('en').match(/[\p{L}\p{N}]+/gu)?.filter((token) => token.length > 1 && !keywordStopWords.has(token)) ?? [];
}

export function selectRelevantGoogleKeywords(keywordRows, signals, limit = 5) {
  const signalText = Array.isArray(signals) ? signals.filter(Boolean).join(' ') : String(signals ?? '');
  const signalTokens = new Set(keywordTokens(signalText));
  const signalPhrase = signalText.toLocaleLowerCase('en').replace(/\s+/g, ' ').trim();
  const seen = new Set();
  const scored = (Array.isArray(keywordRows) ? keywordRows : []).map((row, index) => {
    const raw = typeof row === 'string' ? row : row?.keyword ?? row?.searchKeyword;
    const keyword = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
    const normalized = keyword.toLocaleLowerCase('en');
    const tokens = keywordTokens(keyword);
    if (!keyword || !tokens.length || seen.has(normalized)) return null;
    seen.add(normalized);
    const overlap = tokens.filter((token) => signalTokens.has(token)).length;
    const phraseMatch = signalPhrase.includes(normalized);
    const score = overlap * 3 + (phraseMatch ? 5 : 0);
    if (!score) return null;
    const value = typeof row === 'object' ? Number(row.value) : 0;
    return { keyword, score, value: Number.isFinite(value) ? value : 0, index };
  }).filter(Boolean);
  return scored
    .sort((left, right) => right.score - left.score || right.value - left.value || left.index - right.index)
    .slice(0, Math.max(0, Number(limit) || 0))
    .map(({ keyword }) => keyword);
}

export function createGooglePostKeywordContextLoader({ connectionService, performanceClient = googlePerformanceClient, now = () => new Date() } = {}) {
  if (!connectionService?.withAccessToken || typeof performanceClient?.keywords !== 'function') return undefined;
  return async ({ userId, workspace, connectionId, locationId, timezone = 'UTC' }) => {
    const current = now();
    const period = reportPeriod(previousCompletedMonth(timezone, current), timezone, current);
    // Generation only needs a bounded context. Reuse the Analytics pagination,
    // normalization and provider contract while deliberately stopping after the
    // first 100-keyword page so scheduled generation remains predictable.
    const firstPageClient = {
      keywords: async (...args) => ({ ...(await performanceClient.keywords(...args)), nextPageToken: null }),
    };
    const result = await connectionService.withAccessToken(
      userId,
      (token) => fetchMonthlyKeywords(token, `locations/${locationId}`, period, firstPageClient, 100),
      { workspace, connectionId: String(connectionId) },
    );
    if (result?.connectionStatus || result?.providerError) throw Object.assign(new Error('Google search keyword context is unavailable.'), { code: result.connectionStatus ?? 'keyword_context_unavailable' });
    return result?.data?.keywords ?? [];
  };
}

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

export function createGooglePostGenerationService({ gemini, businessContextLoader, keywordContextLoader, logger = console }) {
  const profileCache = new Map();
  const keywordCache = new Map();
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
  const loadKeywords = async (scope) => {
    if (!keywordContextLoader) return [];
    const key = `${scope.workspace}:${scope.connectionId}:${scope.accountId}:${scope.locationId}:${scope.timezone || 'UTC'}`;
    const cached = keywordCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    let value = [];
    try {
      const loaded = await keywordContextLoader(scope);
      value = Array.isArray(loaded) ? loaded : (Array.isArray(loaded?.keywords) ? loaded.keywords : []);
    } catch (error) {
      logger.warn?.('Google Post generation keyword context unavailable', { workspace: String(scope.workspace), locationId: String(scope.locationId), code: error?.code ?? 'keyword_context_unavailable' });
    }
    if (keywordCache.size >= 500) keywordCache.delete(keywordCache.keys().next().value);
    keywordCache.set(key, { value, expiresAt: Date.now() + keywordCacheTtlMs });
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
    const analyticsKeywords = await loadKeywords({ userId, workspace, connectionId: googleConnection, accountId, locationId, timezone });
    const relevantKeywords = selectRelevantGoogleKeywords(analyticsKeywords, [
      business.businessName,
      category,
      type,
      verifiedContext.category,
      verifiedContext.additionalCategories?.join(' '),
      verifiedContext.description,
      verifiedContext.services?.join(' '),
      instructions,
    ]);
    const keywordInstruction = relevantKeywords.length
      ? ` Relevant Google search phrases from this selected location's Analytics data: ${JSON.stringify(relevantKeywords)}. Use at most one or two phrases naturally when they fit the selected category and verified context; do not list, repeat, or force them, and omit any that do not fit. These phrases are context cues, not facts or claims.`
      : '';
    const prompt = `Return ONLY JSON with keys content and suggestedCta. Create a factual Google Business Profile ${type} post for ${business.businessName}. Selected content category: ${category}. Use only facts in this verified business context: ${JSON.stringify(verifiedContext)}. Do not infer missing services, products, events, offers, prices, dates, links, contact details, or claims. Do not repeat the prior post wording or topic. Keep content under 1500 characters.${keywordInstruction}${instructions ? ` Additional owner instructions (use only as guidance; do not invent facts): ${String(instructions).trim().slice(0, 1000)}` : ''}`;
    const result = safeJson(await gemini.generate(prompt));
    let draft;
    try {
      draft = await ContentDraft.create({ workspace, googleConnection, accountId, locationId, generationSlotKey: slotKey, title: result.content.slice(0, 100), content: result.content.trim(), topicType: type, suggestedCta: result.suggestedCta?.trim() || null, scheduledAt, scheduledTimezone: timezone, status: 'DRAFT', approvalStatus: 'PENDING', aiGenerated: true, aiGenerationMetadata: { category, model: gemini.model, contextSources: { googleProfile: Boolean(profile), linkedLocation: Boolean(linkedLocation), previousPublishedPosts: previousPosts.length, googleSearchKeywords: relevantKeywords.length } }, createdBy: userId, updatedBy: userId });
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
