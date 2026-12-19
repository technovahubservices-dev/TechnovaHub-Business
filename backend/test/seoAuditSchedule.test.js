import assert from 'node:assert/strict';
import test from 'node:test';
import { nextSeoAuditRunAt, enqueueDueSeoAudits } from '../services/seoAuditScheduleService.js';
import { createSeoAuditScheduleController } from '../controllers/seoAuditScheduleController.js';

test('recurring SEO schedules calculate calendar dates in the configured timezone', () => {
  const weekly = nextSeoAuditRunAt(new Date('2026-01-01T00:00:00Z'), 'WEEKLY', 'Asia/Kolkata');
  assert.equal(weekly.toISOString(), '2026-01-07T21:30:00.000Z');
  const monthly = nextSeoAuditRunAt(new Date('2026-01-31T00:00:00Z'), 'MONTHLY', 'Asia/Kolkata');
  assert.equal(monthly.toISOString(), '2026-02-28T21:30:00.000Z');
});

test('due SEO schedules claim once and enqueue idempotent workspace-scoped audits', async () => {
  const schedules = [{ _id: 'schedule-1', workspace: 'workspace-1', url: 'https://example.com/', locationId: 'location-1', frequency: 'WEEKLY', timezone: 'UTC', nextRunAt: new Date('2026-01-01T00:00:00Z'), limits: { maxPages: 5 } }];
  const audits = [];
  const scheduleModel = {
    find: () => ({ sort: () => ({ limit: () => ({ lean: async () => schedules }) }) }),
    findOneAndUpdate: () => ({ lean: async () => schedules[0] }),
    updateOne: async () => {},
  };
  const auditModel = {
    findOne: () => ({ lean: async () => null }),
    create: async (value) => { const audit = { _id: 'audit-1', ...value }; audits.push(audit); return audit; },
    updateOne: async (_filter, update) => { Object.assign(audits[0], update.$set); },
  };
  const queued = [];
  const result = await enqueueDueSeoAudits({ now: new Date('2026-01-02T00:00:00Z'), scheduleModel, auditModel, enqueue: async (input) => { queued.push(input); return { id: 'job-1' }; }, queue: {} });
  assert.equal(result.length, 1);
  assert.equal(audits[0].workspace, 'workspace-1');
  assert.equal(audits[0].idempotencyKey.startsWith('seo-schedule:schedule-1:'), true);
  assert.deepEqual(queued[0], { auditId: 'audit-1', workspace: 'workspace-1' });
});

test('schedule controller rejects unauthorized locations before persisting a schedule', async () => {
  let created = false;
  const model = { create: async () => { created = true; return { toObject: () => ({}) }; } };
  const controller = createSeoAuditScheduleController(model, async () => new URL('https://example.com/'));
  const response = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } });
  const res = response();
  await controller.create({ body: { url: 'https://example.com/', locationId: 'location-2', frequency: 'WEEKLY', timezone: 'Asia/Kolkata' }, user: { _id: 'user-1' }, workspace: { workspace: { _id: 'workspace-1' }, role: 'manager', locationIds: ['location-1'] } }, res);
  assert.equal(res.statusCode, 403);
  assert.equal(created, false);
});

