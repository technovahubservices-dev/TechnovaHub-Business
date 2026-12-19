import SeoAudit from '../models/SeoAudit.js';
import SeoAuditSchedule from '../models/SeoAuditSchedule.js';
import { enqueueSeoAudit } from './jobQueue.js';
import { localWallTimeToUtc, assertTimezone } from './postTimezone.js';

function dateParts(date, timezone) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  return Object.fromEntries(parts.filter((item) => item.type !== 'literal').map((item) => [item.type, Number(item.value)]));
}

export function nextSeoAuditRunAt(from = new Date(), frequency = 'WEEKLY', timezone = 'UTC') {
  assertTimezone(timezone);
  const parts = dateParts(from, timezone);
  const next = new Date(Date.UTC(parts.year, parts.month - 1 + (frequency === 'MONTHLY' ? 1 : 0), parts.day + (frequency === 'MONTHLY' ? 0 : 7), 3, 0, 0));
  const nextParts = dateParts(next, 'UTC');
  const day = frequency === 'MONTHLY' ? 1 : nextParts.day;
  const date = `${nextParts.year}-${String(nextParts.month).padStart(2, '0')}-${String(day).padStart(2, '0')}T03:00:00`;
  return localWallTimeToUtc(date, timezone);
}

export function scheduleIdempotencyKey(schedule, dueAt) {
  return `seo-schedule:${String(schedule._id)}:${new Date(dueAt).toISOString()}`;
}

export async function enqueueDueSeoAudits({ now = new Date(), scheduleModel = SeoAuditSchedule, auditModel = SeoAudit, enqueue = enqueueSeoAudit, queue } = {}) {
  const due = await scheduleModel.find({ enabled: true, nextRunAt: { $lte: now } }).sort('nextRunAt').limit(20).lean();
  const results = [];
  for (const schedule of due) {
    const nextRunAt = nextSeoAuditRunAt(schedule.nextRunAt || now, schedule.frequency, schedule.timezone);
    const claimed = await scheduleModel.findOneAndUpdate({ _id: schedule._id, enabled: true, nextRunAt: schedule.nextRunAt }, { $set: { nextRunAt, lastRunAt: now } }, { new: true }).lean();
    if (!claimed) continue;
    const idempotencyKey = scheduleIdempotencyKey(schedule, schedule.nextRunAt);
    try {
      let audit = await auditModel.findOne({ workspace: schedule.workspace, idempotencyKey }).lean();
      if (!audit) {
        try { audit = await auditModel.create({ workspace: schedule.workspace, locationId: schedule.locationId, url: schedule.url, status: 'QUEUED', crawlStatus: 'QUEUED', crawlVersion: 3, limits: schedule.limits, idempotencyKey, checkedAt: now }); }
        catch (error) { if (error?.code !== 11000) throw error; audit = await auditModel.findOne({ workspace: schedule.workspace, idempotencyKey }).lean(); }
      }
      if (!audit) throw Object.assign(new Error('The scheduled SEO audit could not be created.'), { code: 'seo_schedule_audit_missing' });
      const job = await enqueue({ auditId: audit._id, workspace: schedule.workspace }, { queue });
      if (!job) throw Object.assign(new Error('The SEO audit queue is unavailable.'), { code: 'seo_audit_queue_unavailable' });
      await auditModel.updateOne({ _id: audit._id, workspace: schedule.workspace }, { $set: { jobId: String(job.id), scheduleId: schedule._id } });
      await scheduleModel.updateOne({ _id: schedule._id, workspace: schedule.workspace }, { $set: { lastAuditId: audit._id } });
      results.push({ scheduleId: schedule._id, auditId: audit._id, queued: true });
    } catch (error) {
      await scheduleModel.updateOne({ _id: schedule._id, workspace: schedule.workspace, nextRunAt }, { $set: { nextRunAt: schedule.nextRunAt }, $unset: { lastRunAt: 1, lastAuditId: 1 } }).catch(() => {});
      results.push({ scheduleId: schedule._id, queued: false, reasonCode: error?.code || 'seo_schedule_enqueue_failed' });
    }
  }
  return results;
}

