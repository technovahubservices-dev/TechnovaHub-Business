import test from 'node:test';
import assert from 'node:assert/strict';
import { startGooglePostGenerationScheduler, runWeeklyGooglePostGeneration } from '../services/googlePostGenerationScheduler.js';

test('weekly generation scheduler prevents overlapping runs and can be stopped', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const scheduler = startGooglePostGenerationScheduler({ intervalMs: 60_000, run: async () => { calls += 1; await gate; } });
  const first = scheduler.runNow();
  const second = scheduler.runNow();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  release();
  await Promise.all([first, second]);
  scheduler.stop();
});

test('weekly generation scheduler runs immediately after worker startup for missed-run recovery', async () => {
  let calls = 0;
  const scheduler = startGooglePostGenerationScheduler({ intervalMs: 60_000, run: async () => { calls += 1; } });
  await new Promise((resolve) => setImmediate(resolve));
  scheduler.stop();
  assert.equal(calls, 1);
});

test('automatic weekly generation creates one durable operation and scheduled action', async () => {
  const settings = { workspace: 'workspace-1', googleConnection: 'connection-1', accountId: 'account-1', locationId: 'location-1', postMode: 'AUTOMATIC', automaticPostsEnabled: true, consentStatus: 'GRANTED', consentVersion: 'v1', timezone: 'UTC' };
  const draft = { _id: 'draft-1', scheduledAt: new Date(Date.now() + 3600000), topicType: 'STANDARD' };
  const rows = [];
  const operations = {
    findOne: () => ({ lean: async () => null }),
    create: async (value) => ({ ...value, _id: 'operation-1', toObject() { return this; } }),
    findOneAndUpdate: () => ({ lean: async () => ({ _id: 'operation-1', status: 'QUEUED', version: 1 }) }),
    updateOne: async () => ({}),
  };
  const settingsModel = { find: () => ({ sort: () => ({ limit: () => ({ lean: async () => [settings] }) }) }) };
  const connectionModel = { findOne: () => ({ select: () => ({ lean: async () => ({ _id: 'connection-1', user: 'user-1' }) }) }) };
  const linkModel = { findOne: () => ({ select: () => ({ lean: async () => ({ _id: 'link-1' }) }) }) };
  const draftModel = { find: () => ({ lean: async () => [] }), updateOne: async () => ({}) };
  const generationService = { weekly: async () => [draft] };
  const scheduleAction = async (input) => { rows.push(input); return { queueJobId: 'job-1' }; };
  const redis = { set: async () => 'OK', eval: async () => 1 };
  const result = await runWeeklyGooglePostGeneration({ redis, settingsModel, connectionModel, linkModel, operationModel: operations, draftModel, generationService, scheduleAction });
  assert.equal(result[0].generated, 1);
  assert.equal(result[0].scheduled, 1);
  assert.equal(rows[0].operationVersion, 1);
});

test('suggestions-only weekly generation remains draft-only', async () => {
  const settings = { workspace: 'workspace-2', googleConnection: 'connection-2', accountId: 'account-2', locationId: 'location-2', postMode: 'SUGGESTIONS_ONLY', automaticPostsEnabled: false, consentStatus: 'NOT_GRANTED', timezone: 'UTC' };
  let scheduled = 0;
  const models = {
    settingsModel: { find: () => ({ sort: () => ({ limit: () => ({ lean: async () => [settings] }) }) }) },
    connectionModel: { findOne: () => ({ select: () => ({ lean: async () => ({ _id: 'connection-2', user: 'user-2' }) }) }) },
    linkModel: { findOne: () => ({ select: () => ({ lean: async () => ({ _id: 'link-2' }) }) }) },
    generationService: { weekly: async () => [{ _id: 'draft-2', scheduledAt: new Date(Date.now() + 3600000), topicType: 'STANDARD' }] },
    scheduleAction: async () => { scheduled += 1; },
    redis: { set: async () => 'OK', eval: async () => 1 },
  };
  const result = await runWeeklyGooglePostGeneration({ ...models });
  assert.equal(result[0].mode, 'SUGGESTIONS_ONLY');
  assert.equal(scheduled, 0);
});

test('suggestions-only generation accepts legacy connections without workspace field when location link is scoped', async () => {
  const settings = { workspace: 'workspace-legacy', googleConnection: 'connection-legacy', accountId: 'account-legacy', locationId: 'location-legacy', postMode: 'SUGGESTIONS_ONLY', consentStatus: 'REVOKED', timezone: 'UTC' };
  let generated = 0;
  const result = await runWeeklyGooglePostGeneration({
    settingsModel: { find: () => ({ sort: () => ({ limit: () => ({ lean: async () => [settings] }) }) }) },
    connectionModel: { findOne: (filter) => { assert.equal(filter.workspace, undefined); return { select: () => ({ lean: async () => ({ _id: 'connection-legacy', user: 'user-legacy' }) }) }; } },
    linkModel: { findOne: (filter) => { assert.equal(filter.workspace, 'workspace-legacy'); return { select: () => ({ lean: async () => ({ _id: 'link-legacy' }) }) }; } },
    generationService: { weekly: async () => { generated += 1; return []; } },
    redis: { set: async () => 'OK', eval: async () => 1 },
  });
  assert.equal(generated, 1);
  assert.equal(result[0].mode, 'SUGGESTIONS_ONLY');
});

test('disabled automatic settings are skipped without invoking generation', async () => {
  let generated = 0;
  const settings = { workspace: 'workspace-disabled', googleConnection: 'connection-disabled', accountId: 'account-disabled', locationId: 'location-disabled', postMode: 'AUTOMATIC', automaticPostsEnabled: false, consentStatus: 'NOT_GRANTED', timezone: 'UTC' };
  const result = await runWeeklyGooglePostGeneration({
    settingsModel: { find: () => ({ sort: () => ({ limit: () => ({ lean: async () => [settings] }) }) }) },
    generationService: { weekly: async () => { generated += 1; return []; } },
    connectionModel: { findOne: () => ({ select: () => ({ lean: async () => ({ _id: 'connection-disabled', user: 'user-disabled' }) }) }) },
    linkModel: { findOne: () => ({ select: () => ({ lean: async () => ({ _id: 'link-disabled' }) }) }) },
    redis: { set: async () => 'OK', eval: async () => 1 },
  });
  assert.deepEqual(result, []);
  assert.equal(generated, 0);
});

test('weekly slot uses the saved timezone weekday and date across the UTC day boundary', async () => {
  const { createGooglePostGenerationService } = await import('../services/googlePostGenerationService.js');
  const draftQueries = [];
  const originalFindOne = (await import('../models/ContentDraft.js')).default.findOne;
  const originalCreate = (await import('../models/ContentDraft.js')).default.create;
  const originalBusinessFindById = (await import('../models/Business.js')).default.findById;
  const Draft = (await import('../models/ContentDraft.js')).default;
  const Business = (await import('../models/Business.js')).default;
  Draft.findOne = (filter) => { draftQueries.push(filter); return { lean: async () => null }; };
  Draft.create = async (value) => ({ _id: 'generated', ...value });
  Business.findById = () => ({ select: () => ({ lean: async () => ({ businessName: 'Test business', owner: 'owner' }) }) });
  try {
    const service = createGooglePostGenerationService({ gemini: { model: 'mock', generate: async () => JSON.stringify({ content: 'Weekly update' }) } });
    const settings = { postingFrequency: 'WEEKLY', preferredPostingDays: [2], preferredPostingTimes: ['10:00'], timezone: 'Asia/Kolkata', enabledContentCategories: [] };
    const generated = await service.weekly({ workspace: 'workspace', googleConnection: 'connection', accountId: 'account', locationId: 'location', settings, userId: 'user', leadTimeMs: 7 * 24 * 60 * 60 * 1000 });
    assert.equal(generated.length, 1);
    assert.equal(generated[0].scheduledTimezone, 'Asia/Kolkata');
    assert.equal(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', weekday: 'short' }).format(generated[0].scheduledAt), 'Tue');
    assert.equal(draftQueries[0].scheduledAt.getUTCHours(), 4); // 10:00 IST is 04:30 UTC; assertions below verify exact minute.
    assert.equal(draftQueries[0].scheduledAt.getUTCMinutes(), 30);
  } finally {
    Draft.findOne = originalFindOne;
    Draft.create = originalCreate;
    Business.findById = originalBusinessFindById;
  }
});

test('generation slot recovery includes late runs before publication and applies lead time in the saved timezone', async () => {
  const { weeklyGenerationSlots } = await import('../services/googlePostGenerationService.js');
  const now = new Date('2027-01-04T11:15:00.000Z'); // 16:45 Asia/Kolkata, after the 16:44 generation threshold
  const slots = weeklyGenerationSlots({ postingFrequency: 'WEEKLY', preferredPostingDays: [1], preferredPostingTimes: ['17:00'], timezone: 'Asia/Kolkata' }, now, 30 * 60 * 1000);
  assert.equal(slots.length, 1);
  assert.equal(slots[0].scheduledAt.toISOString(), '2027-01-04T11:30:00.000Z');
  assert.equal(slots[0].generationAt.toISOString(), '2027-01-04T11:00:00.000Z');
});

test('generation slot recovery excludes already-published-time slots and prevents non-future recovery', async () => {
  const { weeklyGenerationSlots } = await import('../services/googlePostGenerationService.js');
  const slots = weeklyGenerationSlots({ postingFrequency: 'WEEKLY', preferredPostingDays: [1], preferredPostingTimes: ['16:00'], timezone: 'Asia/Kolkata' }, new Date('2027-01-04T12:00:00.000Z'), 24 * 60 * 60 * 1000);
  assert.deepEqual(slots, []);
});
