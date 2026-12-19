import SeoAuditSchedule from '../models/SeoAuditSchedule.js';
import { safePublicUrl } from '../services/seoCrawlerService.js';
import { assertTimezone } from '../services/postTimezone.js';
import { nextSeoAuditRunAt } from '../services/seoAuditScheduleService.js';

const workspaceId = (req) => req.workspace.workspace._id;
const locationAllowed = (req, locationId) => !locationId || req.workspace.role === 'business_owner' || !Array.isArray(req.workspace.locationIds) || req.workspace.locationIds.length === 0 || req.workspace.locationIds.includes(String(locationId));
const validFrequency = new Set(['WEEKLY', 'MONTHLY']);

function parseInput(req, existing = {}) {
  const frequency = String(req.body?.frequency || existing.frequency || '').toUpperCase();
  const timezone = String(req.body?.timezone || existing.timezone || 'UTC');
  const locationId = req.body?.locationId === undefined ? existing.locationId ?? null : (req.body.locationId || null);
  if (!validFrequency.has(frequency)) throw Object.assign(new Error('Choose WEEKLY or MONTHLY for the audit frequency.'), { status: 400 });
  assertTimezone(timezone);
  if (!locationAllowed(req, locationId)) throw Object.assign(new Error('You do not have access to this Google location.'), { status: 403, code: 'location_access_denied' });
  return { frequency, timezone, locationId };
}

export function createSeoAuditScheduleController(model = SeoAuditSchedule, validateUrl = safePublicUrl) {
  return {
    list: async (req, res) => res.json({ schedules: await model.find({ workspace: workspaceId(req) }).sort('-createdAt').lean() }),
    create: async (req, res) => {
      try {
        const input = parseInput(req);
        const url = await validateUrl(req.body?.url);
        const schedule = await model.create({ workspace: workspaceId(req), url: url.toString(), ...input, limits: req.body?.limits || null, nextRunAt: nextSeoAuditRunAt(new Date(), input.frequency, input.timezone), createdBy: req.user._id, updatedBy: req.user._id });
        return res.status(201).json({ schedule: schedule.toObject ? schedule.toObject() : schedule });
      } catch (error) { return res.status(error.status || 400).json({ error: error.message || 'The SEO schedule could not be created.', code: error.code || 'invalid_seo_schedule' }); }
    },
    update: async (req, res) => {
      const existing = await model.findOne({ _id: req.params.id, workspace: workspaceId(req) }).lean();
      if (!existing) return res.status(404).json({ error: 'SEO schedule not found.', code: 'seo_schedule_not_found' });
      try {
        const input = parseInput(req, existing);
        const url = req.body?.url === undefined ? existing.url : (await validateUrl(req.body.url)).toString();
        const changes = { ...input, url, updatedBy: req.user._id, ...(req.body?.limits !== undefined ? { limits: req.body.limits } : {}), ...(req.body?.enabled !== undefined ? { enabled: Boolean(req.body.enabled) } : {}) };
        if (input.frequency !== existing.frequency || input.timezone !== existing.timezone) changes.nextRunAt = nextSeoAuditRunAt(new Date(), input.frequency, input.timezone);
        const schedule = await model.findOneAndUpdate({ _id: existing._id, workspace: workspaceId(req) }, { $set: changes }, { new: true, runValidators: true }).lean();
        return res.json({ schedule });
      } catch (error) { return res.status(error.status || 400).json({ error: error.message || 'The SEO schedule could not be updated.', code: error.code || 'invalid_seo_schedule' }); }
    },
    remove: async (req, res) => {
      const schedule = await model.findOneAndUpdate({ _id: req.params.id, workspace: workspaceId(req) }, { $set: { enabled: false, updatedBy: req.user._id } }, { new: true }).lean();
      return schedule ? res.json({ schedule }) : res.status(404).json({ error: 'SEO schedule not found.', code: 'seo_schedule_not_found' });
    },
  };
}

