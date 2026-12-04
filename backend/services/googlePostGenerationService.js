import ContentDraft from '../models/ContentDraft.js';
import Business from '../models/Business.js';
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
const slotDate = (date, time, timezone) => {
  assertTimezone(timezone);
  if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw Object.assign(new Error('Invalid posting time.'), { code: 'invalid_posting_time' });
  const [h, m] = time.split(':').map(Number);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return localWallTimeToUtc(`${year}-${month}-${day}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`, timezone);
};export function validateCalendarSettings(settings) { if (!['WEEKLY','CUSTOM'].includes(settings.postingFrequency)) throw new Error('Invalid posting frequency.'); assertTimezone(settings.timezone); if (!Array.isArray(settings.preferredPostingDays)||settings.preferredPostingDays.some((d)=>!Number.isInteger(d)||!DAYS.has(d))) throw new Error('Invalid posting days.'); if (!Array.isArray(settings.preferredPostingTimes)||settings.preferredPostingTimes.some((t)=>typeof t!=='string'||!/^[0-2]\d:[0-5]\d$/.test(t))) throw new Error('Invalid posting times.'); }
export function createGooglePostGenerationService({ gemini }) { const generate = async ({ workspace, googleConnection, accountId, locationId, type = 'STANDARD', scheduledAt, timezone = 'UTC', category = 'general', userId }) => { if (!TYPES.has(type)) throw new Error('Invalid post type.'); const business = await Business.findById(workspace).select('businessName owner').lean(); if (!business) throw new Error('Workspace not found.'); const prompt = `Return ONLY JSON with keys content and suggestedCta. Create a factual Google Business Profile ${type} post for ${business.businessName}. Category: ${category}. Use only supplied facts; do not invent offers, prices, dates, links or claims. Keep content under 1500 characters.`; const result = safeJson(await gemini.generate(prompt)); const draft = await ContentDraft.create({ workspace, googleConnection, accountId, locationId, title: result.content.slice(0,100), content: result.content.trim(), topicType:type, suggestedCta:result.suggestedCta?.trim()||null, scheduledAt, scheduledTimezone:timezone, status:'DRAFT', approvalStatus:'PENDING', aiGenerated:true, aiGenerationMetadata:{ category, model:gemini.model }, createdBy:userId, updatedBy:userId });
    void notifySafely({ workspace, recipient: business.owner, type: 'DRAFT_APPROVAL', title: 'Google Post draft ready', message: 'An AI-generated Google Post draft is ready for review.', relatedResourceType: 'google_post_draft', relatedResourceId: String(draft._id) });
    return draft; }; return { generate,
  weekly: async ({ workspace, googleConnection, accountId, locationId, settings, userId, now = new Date(), leadTimeMs }) => {
    validateCalendarSettings(settings);
    const timezone = settings.timezone;
    const drafts = [];
    for (const { scheduledAt } of weeklyGenerationSlots(settings, now, leadTimeMs)) {
      const exists = await ContentDraft.findOne({ workspace, googleConnection, accountId, locationId, scheduledAt, topicType: 'STANDARD' }).lean();
      if (exists) continue;
      drafts.push(await generate({ workspace, googleConnection, accountId, locationId, scheduledAt, timezone, category: (settings.enabledContentCategories || [])[drafts.length] || 'general', userId }));
    }
    return drafts;
  },
}; }
