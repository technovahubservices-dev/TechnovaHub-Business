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
import { composeBrandedImage } from './brandingImageCompositionService.js';
import GoogleDriveMedia from '../models/GoogleDriveMedia.js';
import BusinessCatalogItem from '../models/BusinessCatalogItem.js';
import { isReusableGeneratedMedia } from './googleDriveMediaService.js';
import { automaticWeeklyWeekKey, claimWeeklyProviderAttempt, completeWeeklyProviderAttempt, failWeeklyProviderAttempt } from './googlePostWeeklyGenerationGuard.js';
import GooglePostWeeklyGeneration from '../models/GooglePostWeeklyGeneration.js';
import GooglePostManualTestGeneration from '../models/GooglePostManualTestGeneration.js';
import WorkspaceAISettings from '../models/WorkspaceAISettings.js';
import { findNearDuplicatePost, resolveBusinessTopicPlan, validateGeneratedPostFacts } from './googlePostContentDiversity.js';
import { DEVELOPMENT_WEEKLY_GENERATION_LEAD_TIME_MINUTES, DEVELOPMENT_WEEKLY_SLOT_GRACE_MS, isAIQuotaBypassAuthorized, isDevelopmentWeeklySchedulerBypassEnabled } from '../config/development.js';
import { buildPromotionalCreativeDirection } from './promotionalCreativeDirectionService.js';

const TYPES = new Set(['STANDARD', 'EVENT', 'OFFER']);
const COMPLETE_POSTER_BRANDING_MODES = new Set(['ONE_TIME_TEST', 'WEEKLY_COMPLETE_POSTER']);
const DAYS = new Set([0, 1, 2, 3, 4, 5, 6]);
export const DEFAULT_WEEKLY_GENERATION_LEAD_TIME_MINUTES = 24 * 60;
export const MIN_WEEKLY_GENERATION_LEAD_TIME_MINUTES = 15;
export const MAX_WEEKLY_GENERATION_LEAD_TIME_MINUTES = 24 * 60;
export function validateGenerationLeadTimeMinutes(value) {
  const minutes = Number(value);
  const minimum = isDevelopmentWeeklySchedulerBypassEnabled()
    ? DEVELOPMENT_WEEKLY_GENERATION_LEAD_TIME_MINUTES
    : MIN_WEEKLY_GENERATION_LEAD_TIME_MINUTES;
  if (!Number.isInteger(minutes) || minutes < minimum || minutes > MAX_WEEKLY_GENERATION_LEAD_TIME_MINUTES) {
    throw Object.assign(new Error(`Generation lead time must be an integer from ${minimum} to ${MAX_WEEKLY_GENERATION_LEAD_TIME_MINUTES} minutes.`), { code: 'generation_lead_time_invalid', status: 400 });
  }
  return minutes;
}
function localDateParts(date, timezone) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  return Object.fromEntries(parts.filter(({ type }) => type !== 'literal').map(({ type, value }) => [type, value]));
}
function weekdayInTimezone(date, timezone) {
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'short' }).format(date);
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekday);
}
export function weeklyGenerationSlots(settings, now = new Date(), leadTimeMs = undefined, { dueOnly = true } = {}) {
  const normalized = { ...settings, postingFrequency: settings.postingFrequency ?? 'WEEKLY', timezone: settings.timezone ?? 'UTC', preferredPostingDays: settings.preferredPostingDays ?? [], preferredPostingTimes: settings.preferredPostingTimes ?? [], generationLeadTimeMinutes: settings.generationLeadTimeMinutes ?? DEFAULT_WEEKLY_GENERATION_LEAD_TIME_MINUTES };
  validateGenerationLeadTimeMinutes(normalized.generationLeadTimeMinutes);
  const effectiveLeadTimeMs = leadTimeMs === undefined || leadTimeMs === null
    ? normalized.generationLeadTimeMinutes * 60 * 1000
    : leadTimeMs;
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
       const generationAt = new Date(scheduledAt.getTime() - effectiveLeadTimeMs);
      const slotCutoff = isDevelopmentWeeklySchedulerBypassEnabled()
        ? new Date(new Date(now).getTime() - DEVELOPMENT_WEEKLY_SLOT_GRACE_MS)
        : now;
      if (scheduledAt > slotCutoff && (!dueOnly || generationAt <= now)) slots.push({ scheduledAt, generationAt });
    }
  }
  return slots.sort((a, b) => a.scheduledAt - b.scheduledAt);
}
const MAX_IMAGE_DESCRIPTION_LENGTH = 1200;
const invalidAIResponse = () => Object.assign(new Error('Invalid AI response.'), { code: 'invalid_generation' });
const CTA_LABELS = Object.freeze({
  LEARN_MORE: 'Learn More',
  CALL_NOW: 'Call Now',
  BOOK_NOW: 'Book Now',
  CONTACT_US: 'Contact Us',
  GET_QUOTE: 'Get a Quote',
  SHOP_NOW: 'Shop Now',
  ORDER_NOW: 'Order Now',
  SIGN_UP: 'Sign Up',
  VISIT_US: 'Visit Us',
});
export function formatPromotionalCtaLabel(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const normalized = raw.toUpperCase().replace(/[\s-]+/g, '_');
  if (CTA_LABELS[normalized]) return CTA_LABELS[normalized];
  return raw.replace(/\b\w/g, (letter) => letter.toUpperCase());
}
function normalizeDescriptionPoint(item) {
  if (item && typeof item === 'object' && !Array.isArray(item)) {
    const heading = String(item.heading ?? item.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 70);
    const explanation = String(item.explanation ?? item.description ?? item.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 190);
    return explanation ? { heading, explanation } : null;
  }
  const text = String(item ?? '').replace(/\s+/g, ' ').trim().slice(0, 190);
  if (!text) return null;
  const match = text.match(/^([^:]{2,70}):\s*(.+)$/);
  return match ? { heading: match[1].trim(), explanation: match[2].trim().slice(0, 190) } : { heading: '', explanation: text };
}
export function formatGooglePostDescription({ intro = '', points = [], cta = '', maxLength = 1500 } = {}) {
  const cleanIntro = String(intro ?? '').replace(/\s+/g, ' ').trim().slice(0, 280);
  const normalizedPoints = (Array.isArray(points) ? points : []).map(normalizeDescriptionPoint).filter(Boolean).slice(0, 5);
  const cleanCta = String(cta ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
  const introText = cleanIntro;
  const lines = [introText];
  for (const point of normalizedPoints) {
    const line = `• ${point.heading ? `${point.heading}: ` : ''}${point.explanation}`;
    const candidate = [...lines, '', line].join('\n');
    if (candidate.length + (cleanCta ? cleanCta.length + 2 : 0) <= maxLength) lines.push('', line);
  }
  if (cleanCta) {
    const candidate = `${lines.join('\n')}\n\n${cleanCta}`;
    if (candidate.length <= maxLength) lines.push('', cleanCta);
  }
  return lines.join('\n').slice(0, maxLength).trim();
}
const safeJson = (raw, { requireImageDescription = false, structuredDescription = false } = {}) => {
  let value;
  try { value = JSON.parse(raw); } catch { throw invalidAIResponse(); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.content !== 'string' || value.content.trim().length === 0 || value.content.length > 1500) throw invalidAIResponse();
  if (value.title !== undefined && value.title !== null && typeof value.title !== 'string') throw invalidAIResponse();
  if (value.suggestedCta !== undefined && value.suggestedCta !== null && typeof value.suggestedCta !== 'string') throw invalidAIResponse();
  if (value.posterDescription !== undefined && value.posterDescription !== null && typeof value.posterDescription !== 'string') throw invalidAIResponse();
  if (value.supportingPoints !== undefined && (!Array.isArray(value.supportingPoints) || value.supportingPoints.some((item) => typeof item !== 'string'))) throw invalidAIResponse();
  if (value.hashtags !== undefined && !Array.isArray(value.hashtags)) throw invalidAIResponse();
  if (Array.isArray(value.hashtags) && value.hashtags.some((item) => typeof item !== 'string')) throw invalidAIResponse();
  if (requireImageDescription && (typeof value.imageDescription !== 'string' || value.imageDescription.trim().length === 0)) throw invalidAIResponse();
  if (value.imageDescription !== undefined && value.imageDescription !== null && (typeof value.imageDescription !== 'string' || value.imageDescription.trim().length === 0)) throw invalidAIResponse();
  const imageDescription = typeof value.imageDescription === 'string' ? value.imageDescription.trim().slice(0, MAX_IMAGE_DESCRIPTION_LENGTH) : '';
  if (requireImageDescription && !imageDescription) throw invalidAIResponse();
  const descriptionPoints = Array.isArray(value.descriptionPoints)
    ? value.descriptionPoints.map(normalizeDescriptionPoint).filter(Boolean).slice(0, 5)
    : (Array.isArray(value.supportingPoints) ? value.supportingPoints.map(normalizeDescriptionPoint).filter(Boolean).slice(0, 5) : []);
  const descriptionIntro = typeof value.descriptionIntro === 'string' && value.descriptionIntro.trim()
    ? value.descriptionIntro.trim().replace(/\s+/g, ' ').slice(0, 280)
    : (typeof value.posterDescription === 'string' && value.posterDescription.trim() ? value.posterDescription.trim().replace(/\s+/g, ' ').slice(0, 280) : value.content.trim().replace(/\s+/g, ' ').slice(0, 280));
  const suggestedCta = formatPromotionalCtaLabel(value.suggestedCta).slice(0, 80);
  const structuredContent = formatGooglePostDescription({ intro: descriptionIntro, points: descriptionPoints, cta: suggestedCta });
  const legacySupportingPoints = Array.isArray(value.supportingPoints)
    ? value.supportingPoints.map((item) => String(item).trim()).filter(Boolean).slice(0, 5)
    : [];
  return {
    ...value,
    title: typeof value.title === 'string' && value.title.trim()
      ? value.title.trim().slice(0, 100)
      : value.content.trim().replace(/\s+/g, ' ').slice(0, 100),
    suggestedCta,
    ...(structuredDescription ? { descriptionIntro, descriptionPoints, content: structuredContent } : { content: value.content.trim() }),
    posterDescription: typeof value.posterDescription === 'string'
      ? value.posterDescription.trim().slice(0, 280)
      : value.content.trim().replace(/\s+/g, ' ').slice(0, 220),
    supportingPoints: structuredDescription
      ? descriptionPoints.map((item) => item.heading ? `${item.heading}: ${item.explanation}` : item.explanation)
      : legacySupportingPoints,
    hashtags: Array.isArray(value.hashtags) ? value.hashtags.map((item) => item.trim().slice(0, 50)).filter(Boolean).slice(0, 5) : [],
    imageDescription,
  };
};
export function validateCalendarSettings(settings) {
  if (!['WEEKLY', 'CUSTOM'].includes(settings.postingFrequency)) throw new Error('Invalid posting frequency.');
  assertTimezone(settings.timezone);
  if (!Array.isArray(settings.preferredPostingDays) || settings.preferredPostingDays.some((day) => !Number.isInteger(day) || !DAYS.has(day))) throw new Error('Invalid posting days.');
  if (!Array.isArray(settings.preferredPostingTimes) || settings.preferredPostingTimes.some((time) => typeof time !== 'string' || !/^[0-2]\d:[0-5]\d$/.test(time))) throw new Error('Invalid posting times.');
  validateGenerationLeadTimeMinutes(settings.generationLeadTimeMinutes ?? DEFAULT_WEEKLY_GENERATION_LEAD_TIME_MINUTES);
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
const exactPromptText = (value) => typeof value === 'string' ? value.trim() : '';
const promptOverflow = () => Object.assign(new Error('The complete-poster brief cannot fit all required branding and approved content.'), { code: 'complete_poster_prompt_overflow', status: 422 });

export function buildOpenAIImagePrompt({ safetyPrefix, verifiedContext = {}, imageDescription, title, content, posterDescription = '', supportingPoints = [], suggestedCta = '', topicPlan, topicFamily, brandingAddress = '', brandingDetails = {}, creativeDirection = null, generationKey = '', completePoster = false } = {}) {
  const contextItemText = (item) => typeof item === 'string'
    ? item
    : [item?.name, item?.category, item?.description].filter(Boolean).join(': ');
  const context = {
    businessName: openAIContextText(verifiedContext.businessName, 160),
    primaryCategory: openAIContextFact(verifiedContext.category, 160),
    additionalCategories: openAIContextList(verifiedContext.additionalCategories, 4, 100),
    businessDescription: openAIContextText(verifiedContext.description, 500),
    verifiedServices: openAIContextList((verifiedContext.services || []).map(contextItemText), 8, 140),
    website: openAIContextText(verifiedContext.website, 240),
    locationName: openAIContextText(verifiedContext.locationName, 160),
    address: openAIContextText(verifiedContext.location, 280),
    serviceArea: openAIContextValue(verifiedContext.serviceArea, 280),
    verifiedProducts: openAIContextList((verifiedContext.verifiedProducts || []).map(contextItemText), 8, 180),
    targetAudience: openAIContextText(verifiedContext.targetAudience, 240),
    visualStyle: openAIContextText(verifiedContext.visualStyle, 240),
    brandIdentity: openAIContextText(verifiedContext.brandIdentity, 240),
    brandAssets: openAIContextList(verifiedContext.brandAssets, 8, 180),
    approvedWorkspaceContext: openAIContextText(verifiedContext.approvedWorkspaceContext, 700),
  };
  const presentContext = Object.fromEntries(Object.entries(context).filter(([, value]) => Array.isArray(value) ? value.length : Boolean(value)));
  const visualDirection = openAIContextText(imageDescription, 900);
  const postTitle = openAIContextText(title, 140);
  const postContent = openAIContextText(content, 1200);
  const posterDescriptionText = openAIContextText(posterDescription, 320);
  const posterPoints = openAIContextList(supportingPoints, 3, 140);
  const posterCta = openAIContextText(suggestedCta, 80);
  const details = brandingDetails || {};
  const exactBusinessName = exactPromptText(details.businessName || verifiedContext.businessName);
  const exactBusinessAddress = exactPromptText(details.businessAddress || brandingAddress);
  const exactPhone = exactPromptText(details.phoneNumber);
  const exactEmail = exactPromptText(details.emailAddress);
  const exactWebsite = exactPromptText(details.websiteUrl || verifiedContext.website);
  const exactTagline = exactPromptText(details.tagline);
  const exactPrimaryColor = exactPromptText(details.primaryBrandColor);
  const exactSecondaryColor = exactPromptText(details.secondaryBrandColor);
  const exactSocialLinks = Object.entries(details.socialLinks || {}).filter(([, value]) => exactPromptText(value)).map(([key, value]) => `${key}: ${exactPromptText(value)}`);
  const brandingInstruction = context.businessName
    ? `Use the verified business identity of ${JSON.stringify(context.businessName)} when a restrained brand treatment is appropriate; never invent a logo, brand identity, trademark, or other visual mark.`
    : 'Use neutral, professional, category-appropriate branding; never invent a business name, logo, brand identity, trademark, or other visual mark.';
  if (completePoster) {
    const required = [
      safetyPrefix,
      'Create the COMPLETE promotional poster as one cohesive final design. Use exact quoted branding and approved promotional content. Do not create a background-only image, separate text panel, or second composition pass. The output requires human review before approval.',
      `EXACT BUSINESS NAME: ${JSON.stringify(exactBusinessName)}`,
      `EXACT BUSINESS ADDRESS: ${JSON.stringify(exactBusinessAddress)}`,
      `Exact poster headline (approved): ${JSON.stringify(exactPromptText(title))}`,
      `EXACT APPROVED PROMOTIONAL CONTENT: ${JSON.stringify(exactPromptText(content))}`,
      `EXACT APPROVED POSTER DESCRIPTION: ${JSON.stringify(exactPromptText(posterDescription))}`,
      `EXACT APPROVED SUPPORTING POINTS: ${JSON.stringify((Array.isArray(supportingPoints) ? supportingPoints : []).map(exactPromptText))}`,
      `EXACT APPROVED CTA: ${JSON.stringify(exactPromptText(suggestedCta))}`,
      `The supplied original logo image is authoritative. Preserve its recognizable mark, proportions and colors; do not redraw, replace, or invent another logo.`,
      exactPhone ? `EXACT CONFIGURED PHONE: ${JSON.stringify(exactPhone)}` : '',
      exactEmail ? `EXACT CONFIGURED EMAIL: ${JSON.stringify(exactEmail)}` : '',
      exactWebsite ? `EXACT CONFIGURED WEBSITE: ${JSON.stringify(exactWebsite)}` : '',
      exactTagline ? `EXACT CONFIGURED TAGLINE: ${JSON.stringify(exactTagline)}` : '',
      exactPrimaryColor ? `CONFIGURED PRIMARY BRAND COLOR: ${JSON.stringify(exactPrimaryColor)}` : '',
      exactSecondaryColor ? `CONFIGURED SECONDARY BRAND COLOR: ${JSON.stringify(exactSecondaryColor)}` : '',
      exactSocialLinks.length ? `CONFIGURED SOCIAL LINKS (use only when visually relevant): ${JSON.stringify(exactSocialLinks)}` : '',
    ].filter(Boolean);
    let completePrompt = required.join(' ');
    if (completePrompt.length > 4000) throw promptOverflow();
    const optional = [
      `Verified business context: ${JSON.stringify(presentContext)}`,
      `Gemini visual direction: ${exactPromptText(imageDescription).slice(0, 360)}`,
      `Selected topic: ${exactPromptText(topicPlan?.topic || topicFamily).slice(0, 240)}`,
      `Topic format: ${exactPromptText(topicPlan?.format).slice(0, 120)}`,
      `Art direction: ${JSON.stringify(creativeDirection || buildPromotionalCreativeDirection({ topicPlan, verifiedContext, generationKey })).slice(0, 500)}`,
    ];
    for (const line of optional) {
      if (!line.trim()) continue;
      const candidate = `${completePrompt} ${line}`;
      if (candidate.length <= 4000) completePrompt = candidate;
    }
    return completePrompt;
  }
  const prompt = [
    safetyPrefix,
    'Create a business-specific promotional visual for the actual business described below, not a generic stock image.',
    'Choose visual elements that fit the verified category and services. Avoid generic technology imagery for unrelated businesses, and avoid unrelated products, services, people, or misleading visuals.',
    completePoster
      ? 'Create the COMPLETE promotional poster as one cohesive final design. Render the approved headline, supporting description, factual service or benefit points, CTA, exact business name and exact address directly in the poster with professional typography, spacing, hierarchy and contrast. Do not create a background-only image, a separate text panel, or a second composition pass.'
      : 'Use a professional square social-media poster composition with attractive, balanced typography and graphics. Do not render critical business text, contact information, prices, discounts, testimonials, certifications, dates, or unsupported claims; leave text to a trusted backend overlay when applicable.',
    `Verified business context: ${JSON.stringify(presentContext)}`,
    `Gemini image description: ${visualDirection || 'No additional visual direction was provided; use only the verified business context.'}`,
    `Selected post topic: ${openAIContextText(topicPlan?.topic || topicFamily, 500) || 'Use only the verified business context.'}`,
    `Topic-specific visual direction: ${openAIContextText(topicPlan?.label, 180) || 'Keep the visual relevant to the generated post.'}; format: ${openAIContextText(topicPlan?.format, 100) || 'educational post'}.`,
    `Art direction: ${JSON.stringify(creativeDirection || buildPromotionalCreativeDirection({ topicPlan, verifiedContext, generationKey }))}`,
    `Generated post title: ${postTitle || 'Not provided'}`,
    `Generated post content: ${postContent || 'Not provided'}`,
    ...(completePoster ? [
      `Exact poster headline: ${JSON.stringify(postTitle || 'Not provided')}`,
      `Exact poster supporting description: ${JSON.stringify(posterDescriptionText || 'Not provided')}`,
      `Exact poster supporting points: ${JSON.stringify(posterPoints)}`,
      `Exact poster CTA: ${JSON.stringify(posterCta || 'Not provided')}`,
      'The supplied logo image is the authoritative workspace logo reference. Preserve its recognizable mark and colors; do not redraw, replace, or invent another logo.',
      'Use the exact quoted business information above. Do not add extra words, claims, prices, offers, contact details, or alternate addresses. The output remains subject to human visual and text review before approval.',
    ] : []),
    brandingAddress
      ? (completePoster
        ? `Render this exact business address in the final poster footer: ${JSON.stringify(openAIContextText(brandingAddress, 500))}. Do not alter, paraphrase, or invent address text.`
        : `A trusted backend will render this exact business address in the final image footer: ${JSON.stringify(openAIContextText(brandingAddress, 500))}. Do not alter, paraphrase, or invent address text.`)
      : 'No business address is configured; do not invent one.',
    `${brandingInstruction} Maintain clean spacing, accessible contrast, and PNG-ready artwork. Treat absent fields as unknown; never fill them with assumptions.`,
  ].join(' ');
  return prompt.slice(0, 4000);
}

// Reserve the complete maximum approved-content shape before Gemini runs. The
// placeholders match the validated field lengths without inventing content.
export function assertCompletePosterPromptPreflight({ businessName = '', branding = {}, promptLimit = 4000 } = {}) {
  const maxContent = (length) => 'X'.repeat(length);
  const details = { ...branding, businessName: branding.businessName || businessName };
  try {
    const reservedPrompt = buildOpenAIImagePrompt({
      safetyPrefix: 'Create a complete promotional poster in one cohesive design.',
      completePoster: true,
      verifiedContext: { businessName: details.businessName },
      brandingDetails: details,
      title: maxContent(100),
      content: maxContent(1500),
      posterDescription: maxContent(280),
      supportingPoints: [maxContent(100), maxContent(100), maxContent(100)],
      suggestedCta: maxContent(80),
    });
    if (reservedPrompt.length > promptLimit) throw promptOverflow();
  } catch (error) {
    if (error?.code === 'complete_poster_prompt_overflow') throw error;
    throw promptOverflow();
  }
  const requiredBrandingLength = [details.businessName, details.businessAddress, details.phoneNumber, details.emailAddress, details.websiteUrl, details.tagline, details.primaryBrandColor, details.secondaryBrandColor, ...Object.values(details.socialLinks || {})].filter(Boolean).join('').length;
  if (requiredBrandingLength > promptLimit) throw promptOverflow();
  return true;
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

export function createGooglePostGenerationService({ gemini, businessContextLoader, keywordContextLoader, imageGenerator, driveMediaService, brandingLoader, mediaModel = GoogleDriveMedia, draftModel = ContentDraft, businessModel = Business, catalogModel = BusinessCatalogItem, catalogLoader, settingsModel = null, workspacePreferencesLoader, usageModel = null, generationLimits = {}, weeklyModel = GooglePostWeeklyGeneration, manualWeeklyModel = GooglePostManualTestGeneration, semanticSimilarity, contentRegenerationLimit = 2, recentContentLimit = 30, recentContentLoader, logger = console, stageLogger = null, now = () => new Date() }) {
  const runStage = (stage, operation) => stageLogger?.run ? stageLogger.run(stage, operation) : operation();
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
  const loadWorkspacePreferences = async (workspace) => {
    try {
      if (workspacePreferencesLoader) return await workspacePreferencesLoader({ workspace });
      if (!settingsModel?.findOne || mongoose.connection.readyState !== 1) return null;
      const query = settingsModel.findOne({ workspace });
      const selected = typeof query?.select === 'function' ? query.select('businessContext replyTone generationPreferences').lean() : query;
      return selected?.then ? await selected : null;
    } catch (error) {
      logger.warn?.('Google Post generation workspace preferences unavailable', { workspace: String(workspace), code: error?.code ?? 'workspace_preferences_unavailable' });
      return null;
    }
  };
  const loadBranding = async (workspace) => {
    if (!brandingLoader) return null;
    try { return await brandingLoader({ workspace }); }
    catch (error) {
      logger.warn?.('Google Post branding context unavailable', { workspace: String(workspace), code: error?.code ?? 'branding_unavailable' });
      throw error;
    }
  };
  const imagePipelineEnabled = Boolean(imageGenerator?.generate && imageGenerator.configured !== false && driveMediaService?.uploadGeneratedImage);
  const reserveQuota = (workspace, kind, limit, quotaBypass = false) => quotaBypass ? Promise.resolve(null) : usageModel && Number.isInteger(Number(limit))
    ? reserveAIGenerationQuota({ workspace, kind, limit: Number(limit), now: now(), usageModel })
    : Promise.resolve(null);
  const generate = async ({ workspace, googleConnection, accountId, locationId, type = 'STANDARD', scheduledAt, timezone = 'UTC', category = 'general', topic, instructions, userId, slotKey, generateImage = true, automaticWeekly = false, weeklyWeekKey, brandingMode = null, manualWeeklyTest = false, testingQuotaBypass = false }) => {
    if (!TYPES.has(type)) throw new Error('Invalid post type.');
    if (brandingMode && !COMPLETE_POSTER_BRANDING_MODES.has(brandingMode)) throw Object.assign(new Error('Invalid branding mode.'), { code: 'invalid_branding_mode', status: 400 });
    const completePosterMode = COMPLETE_POSTER_BRANDING_MODES.has(brandingMode);
    const completePosterRequested = completePosterMode && !manualWeeklyTest && generateImage !== false;
    if (slotKey) {
      const existing = await draftModel.findOne({ workspace, generationSlotKey: slotKey }).lean();
      if (existing) return existing;
    }
    if (automaticWeekly && !slotKey) throw Object.assign(new Error('Recurring generation requires a weekly quota slot.'), { code: 'weekly_slot_required', status: 400 });
    const business = await businessModel.findById(workspace).select('businessName owner members').lean();
    if (!business) throw new Error('Workspace not found.');
    const quotaBypass = testingQuotaBypass && isAIQuotaBypassAuthorized({ workspace, userId, business });
    if (automaticWeekly && !quotaBypass) requireWeeklyQuota();

    // Creative Testing must fail before Gemini if required workspace branding
    // is unavailable; this protects both provider budgets and exact-text safety.
    const preloadedBranding = completePosterRequested
      ? await runStage('workspace_branding_logo_loading', () => loadBranding(workspace))
      : null;
    if (completePosterRequested && (!preloadedBranding?.logoBuffer || !String(preloadedBranding.businessAddress || '').trim())) {
      const code = brandingMode === 'ONE_TIME_TEST' ? 'creative_testing_branding_unavailable' : 'weekly_complete_poster_branding_unavailable';
      const message = brandingMode === 'ONE_TIME_TEST'
        ? 'Workspace branding and business address are required for complete-poster testing.'
        : 'Workspace branding and business address are required for complete-poster generation.';
      throw Object.assign(new Error(message), { code, status: 409 });
    }
    if (completePosterRequested) assertCompletePosterPromptPreflight({ businessName: business.businessName, branding: preloadedBranding });
    const workspacePreferences = await runStage('workspace_preferences_loading', () => loadWorkspacePreferences(workspace));
    const profile = await runStage('google_business_profile_context_loading', () => loadProfile({ userId, workspace, connectionId: googleConnection, accountId, locationId }));
    let linkedLocation = null;
    let previousPosts = [];
    let catalogItems = [];
    if (recentContentLoader) previousPosts = await runStage('recent_contentdraft_context_loading', () => recentContentLoader({ workspace, googleConnection, accountId, locationId, limit: Math.max(5, Number(recentContentLimit) || 30) })) || [];
    if (catalogLoader) catalogItems = await catalogLoader({ workspace }) || [];
    if (mongoose.connection.readyState === 1) {
      linkedLocation = await GoogleLocationLink.findOne({ workspace, googleConnection, accountResource: `accounts/${accountId}`, locationResource: `accounts/${accountId}/locations/${locationId}`, status: 'linked' }).select('displayName address').lean();
      if (!recentContentLoader) previousPosts = await draftModel.find({ workspace, googleConnection, accountId, locationId, $or: [{ aiGenerated: true }, { status: 'PUBLISHED', 'publication.googlePostId': { $exists: true } }] }).select('title content suggestedCta hashtags topicType generationCategory generationTopic aiGenerationMetadata status').sort({ updatedAt: -1 }).limit(Math.max(5, Number(recentContentLimit) || 30)).lean();
      if (!catalogLoader && catalogModel?.find && mongoose.isObjectIdOrHexString(String(workspace))) catalogItems = await catalogModel.find({ workspace, active: true }).select('kind name category description').sort({ updatedAt: -1 }).limit(20).lean();
    }
    const generationPreferences = workspacePreferences?.generationPreferences && typeof workspacePreferences.generationPreferences === 'object'
      ? workspacePreferences.generationPreferences
      : {};
    const catalogServices = catalogItems.filter((item) => item?.kind === 'SERVICE').map((item) => ({ _id: item._id, name: profileText(item.name, 160), category: profileText(item.category, 100), description: profileText(item.description, 240) })).filter((item) => item.name);
    const catalogProducts = catalogItems.filter((item) => item?.kind === 'PRODUCT').map((item) => ({ _id: item._id, name: profileText(item.name, 160), category: profileText(item.category, 100), description: profileText(item.description, 240) })).filter((item) => item.name);
    const profileServices = (profile?.serviceItems ?? []).map((item) => profileText(item.structuredServiceItem?.description ?? item.freeFormServiceItem?.label, 180)).filter(Boolean).slice(0, 12);
    const primaryCategory = profile?.categories?.primaryCategory?.displayName ?? profile?.categories?.primaryCategory?.name ?? null;
    const preferenceValue = (key, max = 500) => profileText(profile?.[key] ?? generationPreferences?.[key], max) || null;
    const preferenceList = (key, maxItems = 8, maxLength = 240) => (Array.isArray(profile?.[key]) ? profile[key] : Array.isArray(generationPreferences?.[key]) ? generationPreferences[key] : []).map((item) => profileText(item, maxLength)).filter(Boolean).slice(0, maxItems);
    const verifiedContext = {
      businessName: business.businessName,
      locationName: profile?.title ?? linkedLocation?.displayName ?? null,
      category: primaryCategory,
      additionalCategories: (profile?.categories?.additionalCategories ?? []).map((item) => profileText(item.displayName ?? item.name, 120)).filter(Boolean).slice(0, 8),
      description: profileText(profile?.profile?.description, 700) || null,
      location: addressText(profile?.storefrontAddress) || addressText(linkedLocation?.address) || null,
      serviceArea: profile?.serviceArea ?? null,
      services: [...profileServices, ...catalogServices].filter((item, index, values) => values.findIndex((value) => (typeof value === 'string' ? value : value.name) === (typeof item === 'string' ? item : item.name)) === index).slice(0, 12),
      verifiedProducts: catalogProducts,
      targetAudience: preferenceValue('targetAudience', 300),
      visualStyle: preferenceValue('visualStyle', 300),
      brandIdentity: preferenceValue('brandIdentity', 300),
      brandAssets: preferenceList('brandAssets', 8, 240),
      approvedWorkspaceContext: profileText(workspacePreferences?.businessContext, 1000) || null,
      configuredTone: profileText(workspacePreferences?.replyTone, 40) || null,
      website: profileText(profile?.websiteUri, 300) || null,
      recentPosts: previousPosts.map((post) => ({ type: post.topicType, content: profileText(post.content, 350) })),
    };
    const analyticsKeywords = await runStage('performance_keyword_loading', () => loadKeywords({ userId, workspace, connectionId: googleConnection, accountId, locationId, timezone }));
    const relevantKeywords = selectRelevantGoogleKeywords(analyticsKeywords, [
      business.businessName,
      category,
      type,
      verifiedContext.category,
      verifiedContext.additionalCategories?.join(' '),
      verifiedContext.description,
      (verifiedContext.services || []).map((item) => typeof item === 'string' ? item : item?.name).filter(Boolean).join(' '),
      instructions,
    ]);
    const topicSeed = slotKey || createHash('sha256').update(`${workspace}:${googleConnection}:${accountId}:${locationId}:${scheduledAt ? new Date(scheduledAt).toISOString() : 'manual'}:${type}:${category}`).digest('hex');
    const previousTopics = previousPosts.map((post) => post?.generationTopic || post?.aiGenerationMetadata?.topic).filter(Boolean);
    const previousTopicFamilies = previousPosts.map((post) => post?.generationCategory || post?.aiGenerationMetadata?.topicFamily).filter(Boolean);
    const previousSubjectKeys = previousPosts.map((post) => post?.aiGenerationMetadata?.subjectKey || post?.generationSubjectKey).filter(Boolean);
    const previousAngleKeys = previousPosts.map((post) => post?.aiGenerationMetadata?.angleKey || post?.aiGenerationMetadata?.contentAngle).filter(Boolean);
    const resolvedTopicPlan = resolveBusinessTopicPlan({
      slotKey: topicSeed,
      category,
      businessContext: verifiedContext,
      businessName: business.businessName,
      previousTopicFamilies,
      previousTopics,
      previousSubjectKeys,
      previousAngleKeys,
    });
    const fallbackTopic = selectWeeklyTopic({
      slotKey: topicSeed,
      category,
      services: verifiedContext.services,
      previousTopics,
      previousPosts,
    });
    const topicPlan = {
      family: resolvedTopicPlan?.family || 'GENERAL',
      label: resolvedTopicPlan?.label || 'Selected business topic',
      verifiedFacts: resolvedTopicPlan?.verifiedFacts || [...verifiedContext.services, ...verifiedContext.verifiedProducts.map((item) => item.name)].filter(Boolean),
      topic: normalizeTopicText(topic, 300) || resolvedTopicPlan?.topic || fallbackTopic,
      subjectKey: resolvedTopicPlan?.subjectKey || null,
      subjectId: resolvedTopicPlan?.subjectId || null,
      subjectType: resolvedTopicPlan?.subjectType || null,
      subjectLabel: resolvedTopicPlan?.subjectLabel || null,
      angleKey: resolvedTopicPlan?.angleKey || null,
      hook: resolvedTopicPlan?.hook || 'Use a fresh, customer-useful opening rather than a company introduction.',
      structure: resolvedTopicPlan?.structure || 'Use a clear point, practical explanation, and useful next step.',
      cta: resolvedTopicPlan?.cta || 'Use a relevant, low-pressure next step only when suitable.',
      format: resolvedTopicPlan?.format || 'educational post',
    };
    const recentCreativeDirections = previousPosts.map((post) => ({
      ...(post?.aiGenerationMetadata?.creativeDirection || {}),
      topic: post?.generationTopic || post?.aiGenerationMetadata?.topic || '',
    })).filter((item) => item.concept || item.layoutFamily || item.topic);
    const creativeDirection = buildPromotionalCreativeDirection({ topicPlan, verifiedContext, generationKey: topicSeed, recentCreativeDirections, recentTopics: previousTopics });
    verifiedContext.verifiedTopicFacts = topicPlan.verifiedFacts;
    const keywordInstruction = relevantKeywords.length
      ? ` Relevant Google search phrases from this selected location's Analytics data: ${JSON.stringify(relevantKeywords)}. Use at most one or two phrases naturally when they fit the selected category and verified context; do not list, repeat, or force them, and omit any that do not fit. These phrases are context cues, not facts or claims.`
      : '';
    const basePrompt = `Return ONLY JSON with keys title, content, descriptionIntro, descriptionPoints, suggestedCta, hashtags, and imageDescription, plus posterDescription and supportingPoints. Create a factual Google Business Profile ${type} post for ${business.businessName}. Selected content category: ${category}. Selected topic family: ${topicPlan.family}. Selected weekly topic: ${topicPlan.topic}. Hook direction: ${topicPlan.hook}. Structure direction: ${topicPlan.structure}. CTA direction: ${topicPlan.cta}. Use the selected topic as the content angle, but use only facts in this verified business context: ${JSON.stringify(verifiedContext)}. Do not open with a repeated company introduction; lead with the selected problem, question, lesson, workflow or product angle. Do not infer missing services, products, events, offers, features, outcomes, prices, dates, links, contact details, testimonials, certifications, rankings, or claims. Do not repeat the prior post wording, hook, structure or topic. Write clear English unless the verified audience or owner instruction clearly supports natural Tamil-English; do not mix languages randomly. Return descriptionIntro as one short introductory sentence. Return descriptionPoints as 3 to 5 distinct useful factual objects with heading and explanation fields when the verified context supports them; use fewer only when fewer factual points are available. Keep each explanation concise. The application formats these as plain-text bullet points; do not use Markdown or unsupported formatting. Return content as the same intro, bullet points and natural CTA assembled in this order, within 1500 characters. Include a concise, specific title of at most 100 characters. Include posterDescription as a useful one- or two-sentence summary of the selected benefit or service, no more than 280 characters. Include supportingPoints as the same concise points for poster consistency. Include a clear human-readable call to action only when suitable, never an internal enum. Include no more than five relevant hashtags and return an empty array when hashtags would be unnatural or unsuitable for Google Business Profile. Return imageDescription as a concise visual description that matches the selected topic and actual post without adding unsupported claims, text, prices, dates, contact details, logos, or trademarks.${keywordInstruction}${instructions ? ` Additional owner instructions (use only as guidance; do not invent facts): ${String(instructions).trim().slice(0, 1000)}` : ''}`;
    const legacyPrompt = `Return ONLY JSON with keys title, content, suggestedCta, hashtags, and imageDescription, plus posterDescription and supportingPoints. Create a factual Google Business Profile ${type} post for ${business.businessName}. Selected content category: ${category}. Selected topic family: ${topicPlan.family}. Selected weekly topic: ${topicPlan.topic}. Hook direction: ${topicPlan.hook}. Structure direction: ${topicPlan.structure}. CTA direction: ${topicPlan.cta}. Use the selected topic as the content angle, but use only facts in this verified business context: ${JSON.stringify(verifiedContext)}. Do not open with a repeated company introduction; lead with the selected problem, question, lesson, workflow or product angle. Do not infer missing services, products, events, offers, features, outcomes, prices, dates, links, contact details, testimonials, certifications, rankings, or claims. Do not repeat the prior post wording, hook, structure or topic. Write clear English unless the verified audience or owner instruction clearly supports natural Tamil-English; do not mix languages randomly. Keep content between 250 and 1500 characters when the facts support it. Include a concise, specific title of at most 100 characters. Include posterDescription as a useful one- or two-sentence summary of the selected benefit or service, no more than 280 characters. Include supportingPoints as two or three short factual points only when the verified context supports them; otherwise return an empty array. Include a clear human-readable call to action only when suitable, never an internal enum. Include no more than five relevant hashtags and return an empty array when hashtags would be unnatural or unsuitable for Google Business Profile. Return imageDescription as a concise visual description that matches the selected topic and actual post without adding unsupported claims, text, prices, dates, contact details, logos, or trademarks.${keywordInstruction}${instructions ? ` Additional owner instructions (use only as guidance; do not invent facts): ${String(instructions).trim().slice(0, 1000)}` : ''}`;
    const generationPrompt = automaticWeekly ? basePrompt : legacyPrompt;
    const claimWeeklyAttempt = automaticWeekly || manualWeeklyTest;
    const weekKey = claimWeeklyAttempt ? (weeklyWeekKey || automaticWeeklyWeekKey({ scheduledAt: scheduledAt || now(), timezone })) : null;
    const claimModel = manualWeeklyTest || quotaBypass ? manualWeeklyModel : weeklyModel;
    const textClaim = claimWeeklyAttempt
      ? await claimWeeklyProviderAttempt({ workspace, weekKey, generationSlotKey: slotKey, kind: 'TEXT', now: now(), model: claimModel })
      : null;
    let rawGemini;
    let result;
    const reusedWeeklyText = Boolean(textClaim && !textClaim.claimed);
    if (textClaim && !textClaim.claimed) {
      if (String(textClaim.record?.generationSlotKey || '') !== String(slotKey)) throw Object.assign(new Error('The weekly generation allowance is already claimed by another slot.'), { code: 'weekly_generation_already_consumed', status: 409 });
      if (!textClaim.record?.geminiResponse) throw Object.assign(new Error('The weekly Gemini allowance has already been consumed and needs administrator remediation.'), { code: 'weekly_text_allowance_consumed', status: 409 });
      rawGemini = JSON.stringify(textClaim.record.geminiResponse);
    }
    // Creative Testing is a credit-protected single-shot path. Its caller also
    // supplies contentRegenerationLimit: 0, but keep the invariant here so a
    // future caller cannot accidentally add Gemini retries to that path.
    const textAttempts = textClaim || completePosterMode
      ? 1
      : Math.max(1, Math.min(4, Number(contentRegenerationLimit) + 1 || 1));
    for (let attempt = 0; attempt < textAttempts; attempt += 1) {
      try {
        if (rawGemini === undefined) {
          await reserveQuota(workspace, 'TEXT', generationLimits.maxTextGenerationsPerDay, quotaBypass);
          const avoidInstruction = attempt > 0
            ? ` Regeneration ${attempt + 1}: the previous candidate was too similar or unsupported. Change the hook, structure, examples and CTA while staying within verified facts.`
            : '';
          rawGemini = await runStage('gemini_text_generation', () => gemini.generate(`${generationPrompt}${avoidInstruction}`));
        }
        const candidate = safeJson(rawGemini, {
          requireImageDescription: imagePipelineEnabled && generateImage !== false,
          structuredDescription: automaticWeekly,
        });
        validateGeneratedPostFacts(candidate, verifiedContext);
        // A completed same-slot provider result is the persisted idempotency
        // boundary. Reuse it rather than spending another attempt or rejecting
        // a retry because its wording resembles an earlier post.
        const duplicate = reusedWeeklyText ? { duplicate: false } : await findNearDuplicatePost(candidate, previousPosts, { semanticSimilarity });
        if (duplicate.duplicate) {
          const error = Object.assign(new Error('Generated content is too similar to a recent post.'), {
            code: 'content_near_duplicate',
            status: 409,
            similarity: duplicate.lexicalSimilarity,
          });
          if (attempt + 1 >= textAttempts) throw Object.assign(error, { code: 'content_diversity_exhausted' });
          rawGemini = undefined;
          continue;
        }
        result = candidate;
        if (!result.supportingPoints.length) {
          result.supportingPoints = [...(verifiedContext.services || []), ...(verifiedContext.verifiedProducts || [])]
            .map((item) => typeof item === 'string' ? item : item?.name)
            .map((item) => String(item || '').trim())
            .filter(Boolean)
            .slice(0, 3);
        }
        if (textClaim) await completeWeeklyProviderAttempt({ id: textClaim.record._id, kind: 'TEXT', value: JSON.parse(rawGemini), model: claimModel });
        break;
      } catch (error) {
        const retryableContentFailure = ['invalid_generation', 'unsupported_generated_claim', 'unverified_product_reference', 'content_near_duplicate'].includes(error?.code);
        if (retryableContentFailure && attempt + 1 < textAttempts) {
          rawGemini = undefined;
          continue;
        }
        if (textClaim) await failWeeklyProviderAttempt({ id: textClaim.record._id, kind: 'TEXT', error, uncertain: true, model: claimModel }).catch(() => {});
        throw error;
      }
    }
    if (!result) throw Object.assign(new Error('Content generation did not produce an acceptable result.'), { code: 'content_diversity_exhausted', status: 409 });
    const generationKey = slotKey || createHash('sha256').update(`${workspace}:${googleConnection}:${accountId}:${locationId}:${new Date(scheduledAt || now()).toISOString()}:${type}:${category}`).digest('hex');
    let generatedMedia = null;
    if (imagePipelineEnabled && generateImage !== false) {
      const branding = preloadedBranding || (automaticWeekly ? await runStage('workspace_branding_logo_loading', () => loadBranding(workspace)) : null);
      const mediaQueryEnabled = mediaModel && typeof mediaModel.findOne === 'function' && (mediaModel !== GoogleDriveMedia || mongoose.connection.readyState === 1);
      const existingMedia = mediaQueryEnabled
        ? await mediaModel.findOne({ workspace, generationKey }).lean()
        : null;
      if (existingMedia) {
        if (!isReusableGeneratedMedia(existingMedia)) throw Object.assign(new Error('An existing generated media record is incomplete or unavailable for reuse.'), { code: 'media_generation_existing_invalid', status: 409 });
        generatedMedia = { media: existingMedia, reviewStatus: existingMedia.status, deduplicated: true };
      } else {
        const imageClaim = claimWeeklyAttempt
          ? await claimWeeklyProviderAttempt({ workspace, weekKey, generationSlotKey: slotKey, kind: 'IMAGE', now: now(), model: claimModel })
          : null;
        if (imageClaim && !imageClaim.claimed) {
          if (!imageClaim.record?.media) throw Object.assign(new Error('The weekly image allowance has already been consumed and needs administrator remediation.'), { code: 'weekly_image_allowance_consumed', status: 409 });
          const reused = await mediaModel.findOne({ _id: imageClaim.record.media, workspace }).lean();
          if (!reused || !isReusableGeneratedMedia(reused)) throw Object.assign(new Error('The weekly generated image record is unavailable for reuse.'), { code: 'media_generation_existing_invalid', status: 409 });
          generatedMedia = { media: reused, reviewStatus: reused.status, deduplicated: true };
        } else {
          await reserveQuota(workspace, 'IMAGE', generationLimits.maxImageGenerationsPerDay, quotaBypass);
          const safetyPrefix = 'Create a polished square promotional artwork background only. Do not render any words, letters, numbers, captions, labels, UI text, watermarks, signatures, logos, brand marks, or typography; a trusted backend will add exact text and the original uploaded logo. Do not add claims, prices, dates, contact details, offers, or trademarks. Use relevant, high-quality imagery, strong composition, accessible contrast, deliberate negative space, and no tiny unreadable details.';
          const completePoster = completePosterRequested && Boolean(branding?.logoBuffer);
          const imagePrompt = buildOpenAIImagePrompt({ safetyPrefix: completePoster ? 'Create a complete promotional poster in one cohesive design. Do not generate a background-only image and do not rely on a later text-overlay composition.' : safetyPrefix, verifiedContext, topicPlan, topicFamily: topicPlan.family, imageDescription: result.imageDescription, title: result.title, content: result.content, posterDescription: result.posterDescription, supportingPoints: result.supportingPoints, suggestedCta: result.suggestedCta, brandingAddress: branding?.businessAddress, brandingDetails: branding, creativeDirection, generationKey, completePoster });
          try {
            const image = await runStage('openai_image_generation', () => imageGenerator.generate({ prompt: imagePrompt, workspace, generationKey, completePoster, ...(completePoster ? { referenceImage: { buffer: branding.logoBuffer, mimeType: branding.logoMimeType || 'image/png', filename: 'workspace-logo.png' }, retryLimit: 0 } : automaticWeekly ? { retryLimit: 0 } : {}) }));
            const generatedMimeType = image.mimeType || 'image/png';
            const outputFormat = generatedMimeType === 'image/jpeg' ? 'jpeg' : generatedMimeType === 'image/webp' ? 'webp' : 'png';
            const finalBuffer = completePoster
              ? image.buffer
              : branding || result.title || result.suggestedCta
              ? await runStage('sharp_branding_composition', () => composeBrandedImage({ backgroundBuffer: image.buffer, logoBuffer: branding?.logoBuffer, businessAddress: branding?.businessAddress, businessName: business.businessName, headline: result.title, description: result.posterDescription, supportingPoints: result.supportingPoints, cta: result.suggestedCta, textPlacement: creativeDirection.textPlacement, layoutFamily: creativeDirection.layoutFamily, outputFormat }))
              : image.buffer;
            const finalMimeType = generatedMimeType;
            const generatedExtension = image.extension || (finalMimeType === 'image/jpeg' ? 'jpeg' : finalMimeType.slice('image/'.length));
            generatedMedia = await driveMediaService.uploadGeneratedImage({ buffer: finalBuffer, mimeType: finalMimeType, filename: `google-post-${generationKey.slice(0, 16)}.${generatedExtension}`, generationKey, workspaceId: workspace, connectionId: googleConnection, userId, generationMetadata: { model: image.model || imageGenerator.model, category, topicFamily: topicPlan.family, type, topic: topicPlan.topic, subjectKey: topicPlan.subjectKey, subjectId: topicPlan.subjectId, subjectType: topicPlan.subjectType, subjectLabel: topicPlan.subjectLabel, angleKey: topicPlan.angleKey, imageDescription: result.imageDescription, posterDescription: result.posterDescription, descriptionIntro: result.descriptionIntro, descriptionPoints: result.descriptionPoints, supportingPoints: result.supportingPoints, creativeDirection, posterGenerationMode: completePoster ? 'COMPLETE_POSTER_IMAGE_EDIT' : 'LEGACY_BACKGROUND_COMPOSITION', branded: Boolean(branding && (branding.logoBuffer || branding.businessAddress)), businessAddressIncluded: Boolean(branding?.businessAddress), verificationRequired: true, generatedAt: now() } });
            if (imageClaim) await completeWeeklyProviderAttempt({ id: imageClaim.record._id, kind: 'IMAGE', value: generatedMedia.media._id, usage: image.usage, cost: image.cost, requestId: image.requestId, model: claimModel });
          } catch (error) {
            if (imageClaim) await failWeeklyProviderAttempt({ id: imageClaim.record._id, kind: 'IMAGE', error, uncertain: true, model: claimModel }).catch(() => {});
            throw error;
          }
        }
      }
    }
    let draft;
    try {
      draft = await draftModel.create({ workspace, googleConnection, accountId, locationId, generationSlotKey: slotKey, generationCategory: topicPlan.family, generationTopic: topicPlan.topic, ...(generatedMedia?.media?._id ? { mediaAsset: generatedMedia.media._id } : {}), title: result.title || result.content.slice(0, 100), content: result.content.trim(), topicType: type, suggestedCta: result.suggestedCta || null, scheduledAt, scheduledTimezone: timezone, status: 'DRAFT', approvalStatus: 'PENDING', aiGenerated: true, aiGenerationMetadata: { category, topicFamily: topicPlan.family, topic: topicPlan.topic, subjectKey: topicPlan.subjectKey || null, subjectId: topicPlan.subjectId || null, subjectType: topicPlan.subjectType || null, subjectLabel: topicPlan.subjectLabel || null, angleKey: topicPlan.angleKey || null, posterDescription: result.posterDescription || null, descriptionIntro: result.descriptionIntro || null, descriptionPoints: result.descriptionPoints || [], supportingPoints: result.supportingPoints || [], imageDescription: result.imageDescription || null, creativeDirection, model: gemini.model, imageModel: generatedMedia?.media ? (imageGenerator.model || generatedMedia.media.generationMetadata?.model) : null, imageStatus: generatedMedia?.media ? 'PENDING_REVIEW' : imagePipelineEnabled ? 'FAILED' : 'NOT_CONFIGURED', verificationRequired: Boolean(generatedMedia?.media), hashtags: result.hashtags, contextSources: { googleProfile: Boolean(profile), linkedLocation: Boolean(linkedLocation), previousGeneratedPosts: previousPosts.length, googleSearchKeywords: relevantKeywords.length } }, createdBy: userId, updatedBy: userId });
    } catch (error) {
      if (error?.code !== 11000 || !slotKey) throw error;
      const duplicate = await draftModel.findOne({ generationSlotKey: slotKey }).lean();
      if (!duplicate) throw error;
      return duplicate;
    }
    void notifySafely({ workspace, recipient: business.owner, type: 'DRAFT_APPROVAL', title: 'Google Post draft ready', message: 'An AI-generated Google Post draft is ready for review.', relatedResourceType: 'google_post_draft', relatedResourceId: String(draft._id) });
    return draft;
  };

  return {
    generate,
    weekly: async ({ workspace, googleConnection, accountId, locationId, settings, userId, now = new Date(), leadTimeMs, forcedSlot = null, testRunId = null }) => {
      validateRecurringWeeklySettings(settings);
      if (settings.postMode === 'AUTOMATIC' && settings.automaticPostsEnabled) validateAutomaticWeeklySettings(settings);
      const business = await businessModel.findById(workspace).select('owner members').lean();
      const testingQuotaBypass = isAIQuotaBypassAuthorized({ workspace, userId, business });
      if (!testingQuotaBypass) requireWeeklyQuota();
      const timezone = settings.timezone;
      const drafts = [];
      const skippedSlots = [];
      const slotsByWeek = new Map();
      for (const slot of (forcedSlot ? [forcedSlot] : weeklyGenerationSlots(settings, now, leadTimeMs))) {
        const weekKey = automaticWeeklyWeekKey({ scheduledAt: slot.scheduledAt, timezone });
        if (!slotsByWeek.has(weekKey)) slotsByWeek.set(weekKey, slot);
      }
      for (const { scheduledAt } of slotsByWeek.values()) {
        const scope = { workspace, googleConnection, accountId, locationId, scheduledAt, topicType: 'STANDARD' };
        const existing = await draftModel.findOne(scope).lean();
        if (existing) {
          skippedSlots.push({ scheduledAt, reasonCode: 'existing_draft', draftId: String(existing._id) });
          continue;
        }
        const slotKey = generationSlotKey(scope);
        const weekKey = testRunId ? 'TEST-WEEKLY-V1' : automaticWeeklyWeekKey({ scheduledAt, timezone });
        const allSlots = weeklyGenerationSlots(settings, now, leadTimeMs, { dueOnly: false });
        const slotIndex = allSlots.findIndex((slot) => slot.scheduledAt.getTime() === scheduledAt.getTime());
        const categories = settings.enabledContentCategories || [];
        const category = categories.length ? categories[Math.max(0, slotIndex) % categories.length] : 'general';
        try {
          drafts.push(await generate({ workspace, googleConnection, accountId, locationId, scheduledAt, timezone, category, userId, slotKey, automaticWeekly: true, weeklyWeekKey: weekKey, brandingMode: 'WEEKLY_COMPLETE_POSTER', testingQuotaBypass }));
        } catch (error) {
          if (error?.code === 'weekly_generation_already_consumed') {
            skippedSlots.push({ scheduledAt, generationSlotKey: slotKey, reasonCode: error.code });
            continue;
          }
          throw error;
        }
      }
      Object.defineProperty(drafts, 'skippedSlots', { value: skippedSlots, enumerable: false });
      return drafts;
    },
  };
}
