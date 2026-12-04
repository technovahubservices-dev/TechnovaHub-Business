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
