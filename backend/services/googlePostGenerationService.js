import ContentDraft from '../models/ContentDraft.js';
import Business from '../models/Business.js';
import { notifySafely } from './notificationService.js';
import { assertTimezone, localWallTimeToUtc } from './postTimezone.js';

const TYPES = new Set(['STANDARD', 'EVENT', 'OFFER']);
const DAYS = new Set([0, 1, 2, 3, 4, 5, 6]);
const safeJson = (raw) => { let value; try { value = JSON.parse(raw); } catch { throw Object.assign(new Error('Invalid AI response.'), { code: 'invalid_generation' }); } if (!value || typeof value.content !== 'string' || value.content.trim().length === 0 || value.content.length > 1500) throw Object.assign(new Error('Invalid AI response.'), { code: 'invalid_generation' }); return value; };
const slotDate = (date, time, timezone) => {
  assertTimezone(timezone);
  if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw Object.assign(new Error('Invalid posting time.'), { code: 'invalid_posting_time' });
  const [h, m] = time.split(':').map(Number);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return localWallTimeToUtc(`${year}-${month}-${day}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`, timezone);
};export function validateCalendarSettings(settings) { if (!['WEEKLY','CUSTOM'].includes(settings.postingFrequency)) throw new Error('Invalid posting frequency.'); if (!Intl.supportedValuesOf('timeZone').includes(settings.timezone)) throw new Error('Invalid timezone.'); if (!Array.isArray(settings.preferredPostingDays)||settings.preferredPostingDays.some((d)=>!Number.isInteger(d)||!DAYS.has(d))) throw new Error('Invalid posting days.'); if (!Array.isArray(settings.preferredPostingTimes)||settings.preferredPostingTimes.some((t)=>typeof t!=='string'||!/^[0-2]\d:[0-5]\d$/.test(t))) throw new Error('Invalid posting times.'); }
export function createGooglePostGenerationService({ gemini }) { return {
  generate: async ({ workspace, googleConnection, accountId, locationId, type = 'STANDARD', scheduledAt, timezone = 'UTC', category = 'general', userId }) => { if (!TYPES.has(type)) throw new Error('Invalid post type.'); const business = await Business.findById(workspace).select('businessName owner').lean(); if (!business) throw new Error('Workspace not found.'); const prompt = `Return ONLY JSON with keys content and suggestedCta. Create a factual Google Business Profile ${type} post for ${business.businessName}. Category: ${category}. Use only supplied facts; do not invent offers, prices, dates, links or claims. Keep content under 1500 characters.`; const result = safeJson(await gemini.generate(prompt)); const draft = await ContentDraft.create({ workspace, googleConnection, accountId, locationId, title: result.content.slice(0,100), content: result.content.trim(), topicType:type, suggestedCta:result.suggestedCta?.trim()||null, scheduledAt, scheduledTimezone:timezone, status:'DRAFT', approvalStatus:'PENDING', aiGenerated:true, aiGenerationMetadata:{ category, model:gemini.model }, createdBy:userId, updatedBy:userId });
    void notifySafely({ workspace, recipient: business.owner, type: 'DRAFT_APPROVAL', title: 'Google Post draft ready', message: 'An AI-generated Google Post draft is ready for review.', relatedResourceType: 'google_post_draft', relatedResourceId: String(draft._id) });
    return draft; },
  weekly: async ({ workspace, googleConnection, accountId, locationId, settings, userId }) => { validateCalendarSettings(settings); const days=settings.preferredPostingDays.length?settings.preferredPostingDays:[new Date().getUTCDay()]; const times=settings.preferredPostingTimes.length?settings.preferredPostingTimes:['10:00']; const drafts=[]; const start=new Date(); start.setUTCHours(0,0,0,0); for(const day of days.slice(0, settings.postingFrequency==='WEEKLY'?1:days.length)){ const delta=(day-start.getUTCDay()+7)%7; const date=new Date(start); date.setUTCDate(start.getUTCDate()+delta+(delta===0?7:0)); const scheduledAt=slotDate(date,times[drafts.length%times.length],settings.timezone); if(scheduledAt<=new Date()) continue; const exists=await ContentDraft.findOne({workspace,googleConnection,accountId,locationId,scheduledAt,topicType:'STANDARD'}).lean(); if(exists) continue; drafts.push(await service.generate({workspace,googleConnection,accountId,locationId,scheduledAt,timezone:settings.timezone,category:(settings.enabledContentCategories||[])[drafts.length]||'general',userId})); } return drafts; },
}; }
