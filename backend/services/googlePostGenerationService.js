import { createHash } from 'node:crypto';
import mongoose from 'mongoose';
import ContentDraft from '../models/ContentDraft.js';
import Business from '../models/Business.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import { notifySafely } from './notificationService.js';
import { assertTimezone, localWallTimeToUtc } from './postTimezone.js';
import { fetchMonthlyKeywords, previousCompletedMonth, reportPeriod } from './monthlyAnalyticsReportService.js';
import { googlePerformanceClient } from './googlePerformanceClient.js';
import { reserveAIGenerationQuota } from './aiGenerationQuotaService.js';
import GoogleDriveMedia from '../models/GoogleDriveMedia.js';
import { isReusableGeneratedMedia } from './googleDriveMediaService.js';
import { automaticWeeklyWeekKey, claimWeeklyProviderAttempt, completeWeeklyProviderAttempt, failWeeklyProviderAttempt } from './googlePostWeeklyGenerationGuard.js';
import GooglePostWeeklyGeneration from '../models/GooglePostWeeklyGeneration.js';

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
const MAX_IMAGE_DESCRIPTION_LENGTH = 1200;
const invalidAIResponse = () => Object.assign(new Error('Invalid AI response.'), { code: 'invalid_generation' });
const safeJson = (raw, { requireImageDescription = false } = {}) => {
  let value;
  try { value = JSON.parse(raw); } catch { throw invalidAIResponse(); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.content !== 'string' || value.content.trim().length === 0 || value.content.length > 1500) throw invalidAIResponse();
  if (value.title !== undefined && value.title !== null && typeof value.title !== 'string') throw invalidAIResponse();
  if (value.suggestedCta !== undefined && value.suggestedCta !== null && typeof value.suggestedCta !== 'string') throw invalidAIResponse();
  if (value.hashtags !== undefined && !Array.isArray(value.hashtags)) throw invalidAIResponse();
  if (Array.isArray(value.hashtags) && value.hashtags.some((item) => typeof item !== 'string')) throw invalidAIResponse();
  if (requireImageDescription && (typeof value.imageDescription !== 'string' || value.imageDescription.trim().length === 0)) throw invalidAIResponse();
  if (value.imageDescription !== undefined && value.imageDescription !== null && (typeof value.imageDescription !== 'string' || value.imageDescription.trim().length === 0)) throw invalidAIResponse();
  const imageDescription = typeof value.imageDescription === 'string' ? value.imageDescription.trim().slice(0, MAX_IMAGE_DESCRIPTION_LENGTH) : '';
  if (requireImageDescription && !imageDescription) throw invalidAIResponse();
  return {
    ...value,
    title: typeof value.title === 'string' ? value.title.trim().slice(0, 100) : '',
    suggestedCta: typeof value.suggestedCta === 'string' ? value.suggestedCta.trim().slice(0, 150) : '',
    hashtags: Array.isArray(value.hashtags) ? value.hashtags.map((item) => item.trim().slice(0, 50)).filter(Boolean).slice(0, 5) : [],
    imageDescription,
  };
};
export function validateCalendarSettings(settings) {
  if (!['WEEKLY', 'CUSTOM'].includes(settings.postingFrequency)) throw new Error('Invalid posting frequency.');
  assertTimezone(settings.timezone);
  if (!Array.isArray(settings.preferredPostingDays) || settings.preferredPostingDays.some((day) => !Number.isInteger(day) || !DAYS.has(day))) throw new Error('Invalid posting days.');
  if (!Array.isArray(settings.preferredPostingTimes) || settings.preferredPostingTimes.some((time) => typeof time !== 'string' || !/^[0-2]\d:[0-5]\d$/.test(time))) throw new Error('Invalid posting times.');
}

export function validateAutomaticWeeklySettings(settings) {
  validateCalendarSettings(settings);
  if (settings.postingFrequency !== 'WEEKLY' || settings.preferredPostingDays.length !== 1 || settings.preferredPostingTimes.length !== 1) {
    throw Object.assign(new Error('Automatic weekly publishing requires exactly one weekday and one generation time.'), { code: 'strict_weekly_schedule_required', status: 400 });
  }
}

export function validateRecurringWeeklySettings(settings) {
  validateCalendarSettings(settings);
  if (settings.postingFrequency !== 'WEEKLY') {
    throw Object.assign(new Error('Recurring AI generation supports WEEKLY frequency only.'), { code: 'recurring_frequency_weekly_required', status: 400 });
  }
}

export function generationSlotKey({ workspace, googleConnection, accountId, locationId, scheduledAt, topicType = 'STANDARD' }) {
  const identity = `${workspace}:${googleConnection}:${accountId}:${locationId}:${new Date(scheduledAt).toISOString()}:${topicType}`;
  return createHash('sha256').update(identity).digest('hex');
}

const topicTemplates = {
  services: ['A practical guide to {subject}', 'A focused service spotlight on {subject}', 'What customers should know about {subject}', 'A useful local tip related to {subject}'],
  products: ['A closer look at {subject}', 'How to choose the right {subject}', 'A customer-focused spotlight on {subject}', 'Practical guidance related to {subject}'],
  tips: ['A helpful tip about {subject}', 'A practical way to approach {subject}', 'Common questions about {subject}', 'A simple guide related to {subject}'],
  offers: ['A customer value idea related to {subject}', 'A service spotlight for customers considering {subject}', 'Practical guidance before choosing {subject}', 'A helpful customer question about {subject}'],
  events: ['A community-focused update about {subject}', 'What local customers should know about {subject}', 'A timely business perspective on {subject}', 'A customer-friendly introduction to {subject}'],
  updates: ['A business update related to {subject}', 'A customer-focused spotlight on {subject}', 'A useful local perspective on {subject}', 'What customers should know about {subject}'],
  general: ['A practical guide to {subject}', 'A focused business spotlight on {subject}', 'A helpful customer tip about {subject}', 'What local customers should know about {subject}'],
};

const normalizeTopicText = (value, max = 180) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const topicTokens = (value) => keywordTokens(value);
const topicHashIndex = (slotKey, length) => Number.parseInt(String(slotKey || '0').slice(0, 8), 16) % Math.max(1, length);

export function selectWeeklyTopic({ slotKey, category = 'general', services = [], previousTopics = [], previousPosts = [] } = {}) {
  const family = normalizeTopicText(category, 60).toLocaleLowerCase('en') || 'general';
  const templates = topicTemplates[family] || topicTemplates.general;
  const subjects = (Array.isArray(services) ? services : [])
    .map((service) => normalizeTopicText(service, 120))
    .filter(Boolean);
  const subjectPool = subjects.length ? subjects : [family === 'general' ? 'your verified business services' : `${family} services`];
  const candidates = subjectPool.flatMap((subject) => templates.map((template) => template.replace('{subject}', subject)));
  const used = new Set((Array.isArray(previousTopics) ? previousTopics : []).map((topic) => normalizeTopicText(topic, 180).toLocaleLowerCase('en')).filter(Boolean));
  const previousContent = (Array.isArray(previousPosts) ? previousPosts : []).map((post) => normalizeTopicText(typeof post === 'string' ? post : post?.content, 500).toLocaleLowerCase('en')).filter(Boolean);
  const eligible = candidates.filter((candidate) => {
    const normalized = candidate.toLocaleLowerCase('en');
    if (used.has(normalized)) return false;
    const candidateWords = new Set(topicTokens(candidate));
    return !previousContent.some((content) => {
      const overlap = topicTokens(content).filter((token) => candidateWords.has(token)).length;
      return candidateWords.size > 2 && overlap >= Math.ceil(candidateWords.size * 0.75);
    });
  });
  const pool = eligible.length ? eligible : candidates;
  return normalizeTopicText(pool[topicHashIndex(slotKey, pool.length)] || `${family} customer guidance`);
}

const profileText = (value, max = 500) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const addressText = (value) => [Array.isArray(value?.addressLines) ? value.addressLines.join(', ') : null, value?.locality, value?.administrativeArea, value?.postalCode, value?.regionCode].filter(Boolean).join(', ');
const openAIContextText = (value, max = 500) => profileText(value, max).replace(/\s+/g, ' ').trim();
const openAIContextFact = (value, max = 500) => {
  const text = openAIContextText(value, max);
  return ['general', 'general services', 'your verified business services'].includes(text.toLocaleLowerCase('en')) ? '' : text;
};
const openAIContextList = (value, maxItems = 8, maxItemLength = 160) => (Array.isArray(value) ? value : [])
  .map((item) => openAIContextText(item, maxItemLength))
  .filter((item) => item && !['general', 'general services', 'your verified business services'].includes(item.toLocaleLowerCase('en')))
  .slice(0, maxItems);
const openAIContextValue = (value, max = 400) => {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'string') return openAIContextText(value, max);
  try { return JSON.stringify(value).slice(0, max); } catch { return ''; }
};

export function buildOpenAIImagePrompt({ safetyPrefix, verifiedContext = {}, imageDescription, title, content } = {}) {
  const context = {
    businessName: openAIContextText(verifiedContext.businessName, 160),
    primaryCategory: openAIContextFact(verifiedContext.category, 160),
    additionalCategories: openAIContextList(verifiedContext.additionalCategories, 4, 100),
    businessDescription: openAIContextText(verifiedContext.description, 500),
    verifiedServices: openAIContextList(verifiedContext.services, 8, 140),
    website: openAIContextText(verifiedContext.website, 240),
    locationName: openAIContextText(verifiedContext.locationName, 160),
    address: openAIContextText(verifiedContext.location, 280),
    serviceArea: openAIContextValue(verifiedContext.serviceArea, 280),
  };
  const presentContext = Object.fromEntries(Object.entries(context).filter(([, value]) => Array.isArray(value) ? value.length : Boolean(value)));
  const visualDirection = openAIContextText(imageDescription, 900);
  const postTitle = openAIContextText(title, 140);
  const postContent = openAIContextText(content, 1200);
  const brandingInstruction = context.businessName
    ? `Use the verified business identity of ${JSON.stringify(context.businessName)} when a restrained brand treatment is appropriate; never invent a logo, brand identity, trademark, or other visual mark.`
    : 'Use neutral, professional, category-appropriate branding; never invent a business name, logo, brand identity, trademark, or other visual mark.';
  const prompt = [
    safetyPrefix,
    'Create a business-specific promotional visual for the actual business described below, not a generic stock image.',
    'Choose visual elements that fit the verified category and services. Avoid generic technology imagery for unrelated businesses, and avoid unrelated products, services, people, or misleading visuals.',
    'Use a professional square social-media poster composition with attractive, balanced typography and graphics. Do not render critical business text, contact information, prices, discounts, testimonials, certifications, dates, or unsupported claims; leave text to a trusted backend overlay when applicable. Use the verified website only as context and do not invent or render a URL unless explicitly appropriate.',
    `Verified business context: ${JSON.stringify(presentContext)}`,
    `Gemini image description: ${visualDirection || 'No additional visual direction was provided; use only the verified business context.'}`,
    `Generated post title: ${postTitle || 'Not provided'}`,
    `Generated post content: ${postContent || 'Not provided'}`,
    `${brandingInstruction} Maintain clean spacing, accessible contrast, and PNG-ready artwork. Treat absent fields as unknown; never fill them with assumptions.`,
  ].join(' ');
  return prompt.slice(0, 4000);
}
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

export function createGooglePostGenerationService({ gemini, businessContextLoader, keywordContextLoader, imageGenerator, driveMediaService, mediaModel = GoogleDriveMedia, usageModel = null, generationLimits = {}, weeklyModel = GooglePostWeeklyGeneration, logger = console, now = () => new Date() }) {
  const profileCache = new Map();
  const keywordCache = new Map();
  const weeklyQuotaAvailable = () => Boolean(
    weeklyModel
      && typeof weeklyModel.findOneAndUpdate === 'function'
      && typeof weeklyModel.findById === 'function'
      && (weeklyModel !== GooglePostWeeklyGeneration || mongoose.connection.readyState === 1),
  );
  const requireWeeklyQuota = () => {
    if (weeklyQuotaAvailable()) return;
    throw Object.assign(new Error('Weekly AI quota enforcement is temporarily unavailable. Retry after the database connection is restored.'), {
      code: 'weekly_quota_unavailable',
      status: 503,
      retryable: true,
    });
  };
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
  const imagePipelineEnabled = Boolean(imageGenerator?.generate && imageGenerator.configured !== false && driveMediaService?.uploadGeneratedImage);
  const reserveQuota = (workspace, kind, limit) => usageModel && Number.isInteger(Number(limit))
    ? reserveAIGenerationQuota({ workspace, kind, limit: Number(limit), now: now(), usageModel })
    : Promise.resolve(null);
  const generate = async ({ workspace, googleConnection, accountId, locationId, type = 'STANDARD', scheduledAt, timezone = 'UTC', category = 'general', topic, instructions, userId, slotKey, generateImage = true, automaticWeekly = false, weeklyWeekKey }) => {
    if (!TYPES.has(type)) throw new Error('Invalid post type.');
    if (slotKey) {
      const existing = await ContentDraft.findOne({ workspace, generationSlotKey: slotKey }).lean();
      if (existing) return existing;
    }
    if (automaticWeekly) {
      requireWeeklyQuota();
      if (!slotKey) throw Object.assign(new Error('Recurring generation requires a weekly quota slot.'), { code: 'weekly_slot_required', status: 400 });
    }
    const business = await Business.findById(workspace).select('businessName owner').lean();
    if (!business) throw new Error('Workspace not found.');

    const profile = await loadProfile({ userId, workspace, connectionId: googleConnection, accountId, locationId });
    let linkedLocation = null;
    let previousPosts = [];
    let previousGeneratedTopics = [];
    if (mongoose.connection.readyState === 1) {
      linkedLocation = await GoogleLocationLink.findOne({ workspace, googleConnection, accountResource: `accounts/${accountId}`, locationResource: `accounts/${accountId}/locations/${locationId}`, status: 'linked' }).select('displayName address').lean();
      previousPosts = await ContentDraft.find({ workspace, googleConnection, accountId, locationId, status: 'PUBLISHED', 'publication.googlePostId': { $exists: true } }).select('topicType content aiGenerationMetadata').sort({ 'publication.publishedAt': -1 }).limit(5).lean();
      previousGeneratedTopics = await ContentDraft.find({ workspace, googleConnection, accountId, locationId, aiGenerated: true, 'aiGenerationMetadata.topic': { $exists: true } }).select('aiGenerationMetadata.topic').sort({ createdAt: -1 }).limit(20).lean();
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
    const topicSeed = slotKey || createHash('sha256').update(`${workspace}:${googleConnection}:${accountId}:${locationId}:${scheduledAt ? new Date(scheduledAt).toISOString() : 'manual'}:${type}:${category}`).digest('hex');
    const selectedTopic = normalizeTopicText(topic) || selectWeeklyTopic({
      slotKey: topicSeed,
      category,
      services: verifiedContext.services,
      previousTopics: [
        ...previousGeneratedTopics.map((row) => row?.aiGenerationMetadata?.topic),
        ...previousPosts.map((post) => post?.aiGenerationMetadata?.topic),
      ],
      previousPosts,
    });
    const keywordInstruction = relevantKeywords.length
      ? ` Relevant Google search phrases from this selected location's Analytics data: ${JSON.stringify(relevantKeywords)}. Use at most one or two phrases naturally when they fit the selected category and verified context; do not list, repeat, or force them, and omit any that do not fit. These phrases are context cues, not facts or claims.`
      : '';
    const prompt = `Return ONLY JSON with keys title, content, suggestedCta, hashtags, and imageDescription. Create a factual Google Business Profile ${type} post for ${business.businessName}. Selected content category: ${category}. Selected weekly topic: ${selectedTopic}. Use the selected topic as the content angle, but use only facts in this verified business context: ${JSON.stringify(verifiedContext)}. Do not infer missing services, products, events, offers, prices, dates, links, contact details, or claims. Do not repeat the prior post wording or topic. Keep content under 1500 characters. Include a concise title of at most 100 characters. Include a clear call to action only when suitable. Include no more than five relevant hashtags and return an empty array when hashtags would be unnatural or unsuitable for Google Business Profile. Return imageDescription as a concise visual description that matches the post and verified services without adding unsupported claims, text, prices, dates, contact details, logos, or trademarks.${keywordInstruction}${instructions ? ` Additional owner instructions (use only as guidance; do not invent facts): ${String(instructions).trim().slice(0, 1000)}` : ''}`;
    const weekKey = automaticWeekly ? (weeklyWeekKey || automaticWeeklyWeekKey({ scheduledAt, timezone })) : null;
    const textClaim = automaticWeekly
      ? await claimWeeklyProviderAttempt({ workspace, weekKey, generationSlotKey: slotKey, kind: 'TEXT', now: now(), model: weeklyModel })
      : null;
    let rawGemini;
    if (textClaim && !textClaim.claimed) {
      if (String(textClaim.record?.generationSlotKey || '') !== String(slotKey)) throw Object.assign(new Error('The weekly generation allowance is already claimed by another slot.'), { code: 'weekly_generation_already_consumed', status: 409 });
      if (!textClaim.record?.geminiResponse) throw Object.assign(new Error('The weekly Gemini allowance has already been consumed and needs administrator remediation.'), { code: 'weekly_text_allowance_consumed', status: 409 });
      rawGemini = JSON.stringify(textClaim.record.geminiResponse);
    } else {
      try {
        await reserveQuota(workspace, 'TEXT', generationLimits.maxTextGenerationsPerDay);
        rawGemini = await gemini.generate(prompt);
        if (textClaim) await completeWeeklyProviderAttempt({ id: textClaim.record._id, kind: 'TEXT', value: JSON.parse(rawGemini), model: weeklyModel });
      } catch (error) {
        if (textClaim) await failWeeklyProviderAttempt({ id: textClaim.record._id, kind: 'TEXT', error, uncertain: true, model: weeklyModel }).catch(() => {});
        throw error;
      }
    }
    const result = safeJson(rawGemini, { requireImageDescription: imagePipelineEnabled && generateImage !== false });
    const generationKey = slotKey || createHash('sha256').update(`${workspace}:${googleConnection}:${accountId}:${locationId}:${new Date(scheduledAt || now()).toISOString()}:${type}:${category}`).digest('hex');
    let generatedMedia = null;
    if (imagePipelineEnabled && generateImage !== false) {
      const mediaQueryEnabled = mediaModel && typeof mediaModel.findOne === 'function' && (mediaModel !== GoogleDriveMedia || mongoose.connection.readyState === 1);
      const existingMedia = mediaQueryEnabled
        ? await mediaModel.findOne({ workspace, generationKey }).lean()
        : null;
      if (existingMedia) {
        if (!isReusableGeneratedMedia(existingMedia)) throw Object.assign(new Error('An existing generated media record is incomplete or unavailable for reuse.'), { code: 'media_generation_existing_invalid', status: 409 });
        generatedMedia = { media: existingMedia, reviewStatus: existingMedia.status, deduplicated: true };
      } else {
        const imageClaim = automaticWeekly
          ? await claimWeeklyProviderAttempt({ workspace, weekKey, generationSlotKey: slotKey, kind: 'IMAGE', now: now(), model: weeklyModel })
          : null;
        if (imageClaim && !imageClaim.claimed) {
          if (!imageClaim.record?.media) throw Object.assign(new Error('The weekly image allowance has already been consumed and needs administrator remediation.'), { code: 'weekly_image_allowance_consumed', status: 409 });
          const reused = await mediaModel.findOne({ _id: imageClaim.record.media, workspace }).lean();
          if (!reused || !isReusableGeneratedMedia(reused)) throw Object.assign(new Error('The weekly generated image record is unavailable for reuse.'), { code: 'media_generation_existing_invalid', status: 409 });
          generatedMedia = { media: reused, reviewStatus: reused.status, deduplicated: true };
        } else {
          await reserveQuota(workspace, 'IMAGE', generationLimits.maxImageGenerationsPerDay);
          const safetyPrefix = 'Create a polished square PNG promotional artwork. Use the visual description only as creative direction. Do not add claims, text, prices, dates, contact details, offers, logos, or trademarks that are not present in the verified context or post. Use professional, clean, modern branding, strong composition, accessible contrast, and no tiny unreadable text.';
          const imagePrompt = buildOpenAIImagePrompt({ safetyPrefix, verifiedContext, imageDescription: result.imageDescription, title: result.title, content: result.content });
          try {
            const image = await imageGenerator.generate({ prompt: imagePrompt, workspace, generationKey, ...(automaticWeekly ? { retryLimit: 0 } : {}) });
            generatedMedia = await driveMediaService.uploadGeneratedImage({ buffer: image.buffer, filename: `technovahub-${generationKey.slice(0, 16)}.png`, generationKey, workspaceId: workspace, connectionId: googleConnection, userId, generationMetadata: { model: image.model || imageGenerator.model, category, type, topic: selectedTopic, imageDescription: result.imageDescription, generatedAt: now() } });
            if (imageClaim) await completeWeeklyProviderAttempt({ id: imageClaim.record._id, kind: 'IMAGE', value: generatedMedia.media._id, usage: image.usage, requestId: image.requestId, model: weeklyModel });
          } catch (error) {
            if (imageClaim) await failWeeklyProviderAttempt({ id: imageClaim.record._id, kind: 'IMAGE', error, uncertain: true, model: weeklyModel }).catch(() => {});
            throw error;
          }
        }
      }
    }
    let draft;
    try {
      draft = await ContentDraft.create({ workspace, googleConnection, accountId, locationId, generationSlotKey: slotKey, ...(generatedMedia?.media?._id ? { mediaAsset: generatedMedia.media._id } : {}), title: result.title || result.content.slice(0, 100), content: result.content.trim(), topicType: type, suggestedCta: result.suggestedCta || null, scheduledAt, scheduledTimezone: timezone, status: 'DRAFT', approvalStatus: 'PENDING', aiGenerated: true, aiGenerationMetadata: { category, topic: selectedTopic, imageDescription: result.imageDescription || null, model: gemini.model, imageModel: generatedMedia?.media ? (imageGenerator.model || generatedMedia.media.generationMetadata?.model) : null, imageStatus: generatedMedia?.media ? 'PENDING_REVIEW' : imagePipelineEnabled ? 'FAILED' : 'NOT_CONFIGURED', hashtags: result.hashtags, contextSources: { googleProfile: Boolean(profile), linkedLocation: Boolean(linkedLocation), previousPublishedPosts: previousPosts.length, googleSearchKeywords: relevantKeywords.length } }, createdBy: userId, updatedBy: userId });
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
      validateRecurringWeeklySettings(settings);
      if (settings.postMode === 'AUTOMATIC' && settings.automaticPostsEnabled) validateAutomaticWeeklySettings(settings);
      requireWeeklyQuota();
      const timezone = settings.timezone;
      const drafts = [];
      const slotsByWeek = new Map();
      for (const slot of weeklyGenerationSlots(settings, now, leadTimeMs)) {
        const weekKey = automaticWeeklyWeekKey({ scheduledAt: slot.scheduledAt, timezone });
        if (!slotsByWeek.has(weekKey)) slotsByWeek.set(weekKey, slot);
      }
      for (const { scheduledAt } of slotsByWeek.values()) {
        const scope = { workspace, googleConnection, accountId, locationId, scheduledAt, topicType: 'STANDARD' };
        const existing = await ContentDraft.findOne(scope).lean();
        if (existing) continue;
        const slotKey = generationSlotKey(scope);
        const weekKey = automaticWeeklyWeekKey({ scheduledAt, timezone });
        const allSlots = weeklyGenerationSlots(settings, now, leadTimeMs, { dueOnly: false });
        const slotIndex = allSlots.findIndex((slot) => slot.scheduledAt.getTime() === scheduledAt.getTime());
        const categories = settings.enabledContentCategories || [];
        const category = categories.length ? categories[Math.max(0, slotIndex) % categories.length] : 'general';
        try {
          drafts.push(await generate({ workspace, googleConnection, accountId, locationId, scheduledAt, timezone, category, userId, slotKey, automaticWeekly: true, weeklyWeekKey: weekKey }));
        } catch (error) {
          if (error?.code === 'weekly_generation_already_consumed') continue;
          throw error;
        }
      }
      return drafts;
    },
  };
}
