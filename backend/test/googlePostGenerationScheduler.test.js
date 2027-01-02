import test from 'node:test';
import assert from 'node:assert/strict';
import { googlePostSchedulerIntervalMs, normalizeGooglePostSchedulerIntervalMs, startGooglePostGenerationScheduler, runWeeklyGooglePostGeneration, calculateGooglePostScheduleStatus, inspectGenerationConnection, scheduleGeneratedDraft } from '../services/googlePostGenerationScheduler.js';
import { createGooglePostProfileContextLoader, generationSlotKey } from '../services/googlePostGenerationService.js';
import { DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV } from '../config/development.js';

const validWorkspaceLogo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

function testWeeklyModel() {
  let row;
  return {
    findOneAndUpdate: (_filter, update) => ({
      lean: async () => {
        if (update.$setOnInsert) row ??= { _id: 'weekly-test', workspace: 'workspace', weekKey: '2027-W01', generationSlotKey: 'slot', textState: 'NOT_STARTED', imageState: 'NOT_STARTED' };
        if (update.$set) row = { ...row, ...update.$set };
        return row;
      },
    }),
    findById: () => ({ lean: async () => row }),
  };
}

test('generation profile context accepts the direct Google location response shape', async () => {
  const loader = createGooglePostProfileContextLoader({
    connectionService: { withAccessToken: async (_user, fn) => fn('access-token') },
    profileClient: { location: async () => ({ title: 'Verified location', categories: { primaryCategory: { displayName: 'Bakery' } } }) },
  });
  const profile = await loader({ userId: 'user-1', workspace: 'workspace-1', connectionId: 'connection-1', locationId: 'location-1' });
  assert.equal(profile.title, 'Verified location');
  assert.equal(profile.categories.primaryCategory.displayName, 'Bakery');
});

test('generation connection diagnostics distinguish missing credentials from a usable connection', async () => {
  const chain = (value) => ({ select: () => ({ lean: async () => value }) });
  const missing = await inspectGenerationConnection({ connectionId: 'missing', connectionModel: { findOne: (filter) => chain(filter.credentials ? null : null) } });
  assert.equal(missing.reasonCode, 'connection_not_found');
  const reauth = await inspectGenerationConnection({ connectionId: 'reauth', connectionModel: { findOne: (filter) => chain(filter.credentials ? null : { _id: 'reauth', reconnectRequired: true }) } });
  assert.equal(reauth.reasonCode, 'reauthorization_required');
  const ready = await inspectGenerationConnection({ connectionId: 'ready', connectionModel: { findOne: (filter) => chain(filter.credentials ? { _id: 'ready', user: 'owner' } : null) } });
  assert.equal(ready.reasonCode, null);
  assert.equal(ready.connection.user, 'owner');
});

test('schedule status recalculates configured generation/publication separately from queued operations', () => {
  const settings = { postingFrequency: 'WEEKLY', timezone: 'Asia/Kolkata', preferredPostingDays: [6], preferredPostingTimes: ['12:27'] };
  const now = new Date('2026-12-05T07:30:00.000Z'); // 13:00 IST, after Saturday slot
  const status = calculateGooglePostScheduleStatus(settings, now, 24 * 60 * 60 * 1000, new Date('2026-12-11T10:30:00.000Z'));
  assert.equal(status.nextConfiguredPublicationAt.toISOString(), '2026-12-12T06:57:00.000Z');
  assert.equal(status.nextConfiguredGenerationAt.toISOString(), '2026-12-11T06:57:00.000Z');
  assert.equal(status.earliestQueuedPublicationAt.toISOString(), '2026-12-11T10:30:00.000Z');
});

test('schedule status uses the workspace lead time and preserves timezone boundaries', () => {
  const settings = { postingFrequency: 'WEEKLY', timezone: 'Asia/Kolkata', preferredPostingDays: [2], preferredPostingTimes: ['18:25'], generationLeadTimeMinutes: 15 };
  const status = calculateGooglePostScheduleStatus(settings, new Date('2026-12-29T12:00:00.000Z'));
  assert.equal(status.nextConfiguredGenerationAt.toISOString(), '2026-12-29T12:40:00.000Z');
  assert.equal(status.nextConfiguredPublicationAt.toISOString(), '2026-12-29T12:55:00.000Z');
});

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

test('generation polling interval defaults to one minute and clamps invalid or too-frequent values', () => {
  assert.equal(googlePostSchedulerIntervalMs({}), 60_000);
  assert.equal(googlePostSchedulerIntervalMs({ GOOGLE_POST_SCHEDULER_INTERVAL_MS: '45000' }), 45_000);
  assert.equal(googlePostSchedulerIntervalMs({ GOOGLE_POST_SCHEDULER_INTERVAL_MS: '1000' }), 30_000);
  assert.equal(googlePostSchedulerIntervalMs({ GOOGLE_POST_SCHEDULER_INTERVAL_MS: 'not-a-number' }), 60_000);
  assert.equal(normalizeGooglePostSchedulerIntervalMs(Infinity), 60_000);
});

test('generation status next check uses the configured polling interval', async () => {
  const updates = [];
  const settings = { workspace: 'workspace-interval', googleConnection: 'connection-interval', accountId: 'account-interval', locationId: 'location-interval', postMode: 'SUGGESTIONS_ONLY', timezone: 'UTC', preferredPostingDays: [1], preferredPostingTimes: ['10:00'] };
  const now = new Date('2027-01-04T12:00:00.000Z');
  await runWeeklyGooglePostGeneration({
    now,
    intervalMs: 45_000,
    settingsModel: {
      find: () => ({ sort: () => ({ limit: () => ({ lean: async () => [settings] }) }) }),
      updateOne: async (_filter, update) => { updates.push(update); },
    },
    connectionModel: { findOne: () => ({ select: () => ({ lean: async () => ({ _id: settings.googleConnection, user: 'user-interval' }) }) }) },
    linkModel: { findOne: () => ({ select: () => ({ lean: async () => ({ _id: 'link-interval' }) }) }) },
    generationService: { weekly: async () => [] },
    redis: { set: async () => 'OK', eval: async () => 1 },
  });
  assert.equal(updates.at(-1).$set.generationStatus.nextExpectedRunAt.toISOString(), '2027-01-04T12:00:45.000Z');
});

test('NO_DUE_SLOTS replaces a previous SUCCESS and persists as a valid status', async () => {
  const updates = [];
  const settings = { workspace: 'workspace-no-slot', googleConnection: 'connection-no-slot', accountId: 'account-no-slot', locationId: 'location-no-slot', postMode: 'SUGGESTIONS_ONLY', timezone: 'UTC', preferredPostingDays: [1], preferredPostingTimes: ['10:00'] };
  const result = await runWeeklyGooglePostGeneration({
    now: new Date('2027-01-04T12:00:00.000Z'),
    settingsModel: {
      find: () => ({ sort: () => ({ limit: () => ({ lean: async () => [settings] }) }) }),
      updateOne: async (filter, update) => { updates.push({ filter, update }); return { acknowledged: true }; },
    },
    connectionModel: { findOne: () => ({ select: () => ({ lean: async () => ({ _id: settings.googleConnection, user: 'user-no-slot' }) }) }) },
    linkModel: { findOne: () => ({ select: () => ({ lean: async () => ({ _id: 'link-no-slot' }) }) }) },
    generationService: { weekly: async () => [] },
    redis: { set: async () => 'OK', eval: async () => 1 },
  });
  assert.equal(result[0].status, 'NO_DUE_SLOTS');
  assert.equal(updates.at(-1).update.$set.generationStatus.lastResult, 'NO_DUE_SLOTS');
  assert.notEqual(updates.at(-1).update.$set.generationStatus.lastResult, 'SUCCESS');
});

test('a due slot blocked by the duplicate guard is reported as SKIPPED, not NO_DUE_SLOTS', async () => {
  const updates = [];
  const settings = { workspace: 'workspace-duplicate-slot', googleConnection: 'connection-duplicate-slot', accountId: 'account-duplicate-slot', locationId: 'location-duplicate-slot', postMode: 'SUGGESTIONS_ONLY', timezone: 'UTC', preferredPostingDays: [1], preferredPostingTimes: ['10:00'], generationLeadTimeMinutes: 60 };
  const skipped = [];
  Object.defineProperty(skipped, 'skippedSlots', { value: [{ generationSlotKey: 'slot-duplicate', reasonCode: 'existing_draft' }], enumerable: false });
  const result = await runWeeklyGooglePostGeneration({
    now: new Date('2027-01-04T09:30:00.000Z'),
    settingsModel: { find: () => ({ sort: () => ({ limit: () => ({ lean: async () => [settings] }) }) }), updateOne: async (_filter, update) => { updates.push(update); } },
    connectionModel: { findOne: () => ({ select: () => ({ lean: async () => ({ _id: settings.googleConnection, user: 'user-duplicate-slot' }) }) }) },
    linkModel: { findOne: () => ({ select: () => ({ lean: async () => ({ _id: 'link-duplicate-slot' }) }) }) },
    generationService: { weekly: async () => skipped },
    redis: { set: async () => 'OK', eval: async () => 1 },
  });
  assert.equal(result[0].dueSlotCount, 1);
  assert.equal(result[0].status, 'SKIPPED');
  assert.equal(result[0].reasonCode, 'existing_draft');
  assert.equal(updates.at(-1).$set.generationStatus.lastResult, 'SKIPPED');
  assert.equal(updates.at(-1).$set.generationStatus.lastError, 'existing_draft');
});

test('a due slot blocked by weekly quota is reported as FAILED with its retryable reason', async () => {
  const updates = [];
  const settings = { workspace: 'workspace-quota-slot', googleConnection: 'connection-quota-slot', accountId: 'account-quota-slot', locationId: 'location-quota-slot', postMode: 'SUGGESTIONS_ONLY', timezone: 'UTC', preferredPostingDays: [1], preferredPostingTimes: ['10:00'], generationLeadTimeMinutes: 60 };
  const result = await runWeeklyGooglePostGeneration({
    now: new Date('2027-01-04T09:30:00.000Z'),
    settingsModel: { find: () => ({ sort: () => ({ limit: () => ({ lean: async () => [settings] }) }) }), updateOne: async (_filter, update) => { updates.push(update); } },
    connectionModel: { findOne: () => ({ select: () => ({ lean: async () => ({ _id: settings.googleConnection, user: 'user-quota-slot' }) }) }) },
    linkModel: { findOne: () => ({ select: () => ({ lean: async () => ({ _id: 'link-quota-slot' }) }) }) },
    generationService: { weekly: async () => { throw Object.assign(new Error('weekly quota unavailable'), { code: 'weekly_quota_unavailable' }); } },
    redis: { set: async () => 'OK', eval: async () => 1 },
  });
  assert.equal(result[0].dueSlotCount, 1);
  assert.equal(result[0].status, 'FAILED');
  assert.equal(result[0].reasonCode, 'weekly_quota_unavailable');
  assert.equal(updates.at(-1).$set.generationStatus.lastResult, 'FAILED');
  assert.equal(updates.at(-1).$set.generationStatus.lastError, 'weekly_quota_unavailable');
});

test('scheduler logs structured status persistence failures without sensitive data', async () => {
  const logs = [];
  const settings = { workspace: 'workspace-status-error', googleConnection: 'connection-status-error', accountId: 'account-status-error', locationId: 'location-status-error', postMode: 'SUGGESTIONS_ONLY', timezone: 'UTC' };
  await runWeeklyGooglePostGeneration({
    settingsModel: {
      find: () => ({ sort: () => ({ limit: () => ({ lean: async () => [settings] }) }) }),
      updateOne: async () => { throw Object.assign(new Error('validation failed'), { code: 'VALIDATION_ERROR' }); },
    },
    connectionModel: { findOne: () => ({ select: () => ({ lean: async () => ({ _id: settings.googleConnection, user: 'user-status-error' }) }) }) },
    linkModel: { findOne: () => ({ select: () => ({ lean: async () => ({ _id: 'link-status-error' }) }) }) },
    generationService: { weekly: async () => [] },
    redis: { set: async () => 'OK', eval: async () => 1 },
    logger: { info() {}, warn(message, details) { logs.push({ message, details }); } },
  });
  const entry = logs.find(({ message }) => message === 'Google Post generation status persistence failed');
  assert.ok(entry);
  assert.equal(entry.details.attemptedStatus, 'NO_DUE_SLOTS');
  assert.equal(entry.details.workspace, settings.workspace);
  assert.equal(entry.details.connection, settings.googleConnection);
  assert.equal(entry.details.locationId, settings.locationId);
  assert.equal(entry.details.code, 'VALIDATION_ERROR');
  assert.equal(Object.hasOwn(entry.details, 'token'), false);
});

test('weekly generation scheduler runs immediately after worker startup for missed-run recovery', async () => {
  let calls = 0;
  const scheduler = startGooglePostGenerationScheduler({ intervalMs: 60_000, run: async () => { calls += 1; } });
  await new Promise((resolve) => setImmediate(resolve));
  scheduler.stop();
  assert.equal(calls, 1);
});

test('automatic weekly generation creates one durable operation and scheduled action', async () => {
  const settings = { workspace: 'workspace-1', googleConnection: 'connection-1', accountId: 'account-1', locationId: 'location-1', postMode: 'AUTOMATIC', automaticPostsEnabled: true, consentStatus: 'GRANTED', consentVersion: 'v1', consentAcceptedAt: new Date(Date.now() - 1000), timezone: 'UTC' };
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

test('automatic generation with forged GRANTED status but no acceptance timestamp creates no publication operation', async () => {
  const settings = { workspace: 'workspace-forged', googleConnection: 'connection-forged', accountId: 'account-forged', locationId: 'location-forged', postMode: 'AUTOMATIC', automaticPostsEnabled: true, consentStatus: 'GRANTED', consentVersion: 'v1', timezone: 'UTC' };
  let generated = 0;
  let queued = 0;
  const result = await runWeeklyGooglePostGeneration({
    settingsModel: { find: () => ({ sort: () => ({ limit: () => ({ lean: async () => [settings] }) }) }), updateOne: async () => ({}) },
    generationService: { weekly: async () => { generated += 1; return []; } },
    operationModel: { create: async () => { throw new Error('must not create'); } },
    scheduleAction: async () => { queued += 1; },
  });
  assert.deepEqual(result, []);
  assert.equal(generated, 0);
  assert.equal(queued, 0);
});

test('development weekly timing grace preserves consent and queues a narrowly late slot through the normal action path', async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousBypass = process.env[DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV];
  try {
    process.env.NODE_ENV = 'development';
    process.env[DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV] = 'true';
    const now = new Date();
    const rows = [];
    const operation = { _id: 'operation-dev', status: 'SCHEDULED', version: 1 };
    const result = await scheduleGeneratedDraft({
      draft: { _id: 'draft-dev', scheduledAt: new Date(now.getTime() - 30_000), topicType: 'STANDARD' },
      settings: { postingFrequency: 'WEEKLY', publishToGoogle: true, timezone: 'UTC', googleConnection: 'connection-dev', accountId: 'account-dev', locationId: 'location-dev' },
      workspace: 'workspace-dev',
      userId: 'user-dev',
      operationModel: {
        findOne: () => ({ lean: async () => null }),
        create: async (value) => ({ ...value, ...operation, toObject() { return this; } }),
        findOneAndUpdate: () => ({ lean: async () => ({ ...operation, status: 'QUEUED' }) }),
        updateOne: async () => ({}),
      },
      scheduleAction: async (input) => { rows.push(input); return { queueJobId: 'job-dev' }; },
      draftModel: { updateOne: async () => ({}) },
    });
    assert.equal(result.queued, true);
    assert.equal(rows.length, 1);
    assert.ok(new Date(rows[0].scheduledAt) > now);
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    if (previousBypass === undefined) delete process.env[DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV];
    else process.env[DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV] = previousBypass;
  }
});

test('development weekly timing grace lets the natural scheduler resume an approved held draft', async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousBypass = process.env[DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV];
  try {
    process.env.NODE_ENV = 'development';
    process.env[DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV] = 'true';
    const now = new Date('2027-01-04T10:00:30.000Z');
    const settings = { workspace: 'workspace-held', googleConnection: 'connection-held', accountId: 'account-held', locationId: 'location-held', postMode: 'AUTOMATIC', automaticPostsEnabled: true, consentStatus: 'GRANTED', consentVersion: 'v1', consentAcceptedAt: new Date(now.getTime() - 1000), timezone: 'UTC', preferredPostingDays: [1], preferredPostingTimes: ['10:00'], generationLeadTimeMinutes: 1 };
    const scheduledAt = new Date('2027-01-04T10:00:00.000Z');
    const heldDraft = { _id: 'draft-held', mediaAsset: 'media-approved', scheduledAt, generationSlotKey: generationSlotKey({ ...settings, scheduledAt, topicType: 'STANDARD' }), topicType: 'STANDARD', status: 'DRAFT', aiGenerated: true, approvalStatus: 'PENDING' };
    const rows = [];
    const operations = {
      findOne: () => ({ lean: async () => null }),
      create: async (value) => ({ ...value, _id: 'operation-held', toObject() { return this; } }),
      findOneAndUpdate: () => ({ lean: async () => ({ _id: 'operation-held', status: 'QUEUED', version: 1 }) }),
      updateOne: async () => ({}),
    };
    const skipped = [];
    Object.defineProperty(skipped, 'skippedSlots', { value: [{ reasonCode: 'existing_draft' }], enumerable: false });
    const result = await runWeeklyGooglePostGeneration({
      now,
      settingsModel: {
        find: () => ({ sort: () => ({ limit: () => ({ lean: async () => [settings] }) }) }),
        updateOne: async () => ({}),
      },
      connectionModel: { findOne: () => ({ select: () => ({ lean: async () => ({ _id: 'connection-held', user: 'user-held' }) }) }) },
      linkModel: { findOne: () => ({ select: () => ({ lean: async () => ({ _id: 'link-held' }) }) }) },
      generationService: { weekly: async () => skipped },
      draftModel: { find: () => ({ lean: async () => [heldDraft] }), updateOne: async () => ({}) },
      mediaModel: { findOne: () => ({ select: () => ({ lean: async () => ({ status: 'AVAILABLE' }) }) }) },
      operationModel: operations,
      scheduleAction: async (input) => { rows.push(input); return { queueJobId: 'job-held' }; },
      redis: { set: async () => 'OK', eval: async () => 1 },
    });
    assert.equal(result[0].scheduled, 1);
    assert.equal(rows.length, 1);
    assert.ok(new Date(rows[0].scheduledAt) > now);
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    if (previousBypass === undefined) delete process.env[DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV];
    else process.env[DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV] = previousBypass;
  }
});

test('late weekly recovery only considers the exact current weekly slot identity', async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousBypass = process.env[DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV];
  try {
    process.env.NODE_ENV = 'development';
    process.env[DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV] = 'true';
    const now = new Date('2027-01-04T10:00:30.000Z');
    const settings = { workspace: 'workspace-identity', googleConnection: 'connection-identity', accountId: 'account-identity', locationId: 'location-identity', postMode: 'AUTOMATIC', automaticPostsEnabled: true, consentStatus: 'GRANTED', consentVersion: 'v1', consentAcceptedAt: new Date(now.getTime() - 1000), timezone: 'UTC', preferredPostingDays: [1], preferredPostingTimes: ['10:00'], generationLeadTimeMinutes: 1 };
    const scheduledAt = new Date('2027-01-04T10:00:00.000Z');
    const expectedWeeklySlotKey = generationSlotKey({ ...settings, scheduledAt, topicType: 'STANDARD' });
    const candidates = [
      { name: 'held one-time draft', generationSlotKey: 'one-time:held', expectedScheduled: 0 },
      { name: 'unrelated AI draft', generationSlotKey: 'unrelated-ai-slot', expectedScheduled: 0 },
      { name: 'mismatched weekly slot', generationSlotKey: generationSlotKey({ ...settings, scheduledAt: new Date('2027-01-04T10:01:00.000Z'), topicType: 'STANDARD' }), expectedScheduled: 0 },
      { name: 'valid weekly draft', generationSlotKey: expectedWeeklySlotKey, expectedScheduled: 1 },
    ];

    for (const candidate of candidates) {
      let scheduled = 0;
      const operationModel = {
        findOne: () => ({ lean: async () => null }),
        create: async (value) => ({ ...value, _id: `operation-${candidate.name}`, toObject() { return this; } }),
        findOneAndUpdate: () => ({ lean: async () => ({ _id: `operation-${candidate.name}`, status: 'QUEUED', version: 1 }) }),
        updateOne: async () => ({}),
      };
      const draft = { _id: `draft-${candidate.name}`, scheduledAt, generationSlotKey: candidate.generationSlotKey, topicType: 'STANDARD', status: 'DRAFT', aiGenerated: true, approvalStatus: 'PENDING' };
      const result = await runWeeklyGooglePostGeneration({
        now,
        settingsModel: { find: () => ({ sort: () => ({ limit: () => ({ lean: async () => [settings] }) }) }), updateOne: async () => ({}) },
        connectionModel: { findOne: () => ({ select: () => ({ lean: async () => ({ _id: settings.googleConnection, user: 'user-identity' }) }) }) },
        linkModel: { findOne: () => ({ select: () => ({ lean: async () => ({ _id: 'link-identity' }) }) }) },
        generationService: { weekly: async () => [] },
        draftModel: {
          find: (filter) => {
            assert.equal(filter.workspace, settings.workspace);
            assert.equal(filter.googleConnection, settings.googleConnection);
            assert.equal(filter.accountId, settings.accountId);
            assert.equal(filter.locationId, settings.locationId);
            assert.equal(filter.generationSlotKey.$in.includes(expectedWeeklySlotKey), true);
            return { lean: async () => filter.generationSlotKey.$in.includes(draft.generationSlotKey) ? [draft] : [] };
          },
          updateOne: async () => ({}),
        },
        operationModel,
        scheduleAction: async () => { scheduled += 1; return { queueJobId: `job-${candidate.name}` }; },
        redis: { set: async () => 'OK', eval: async () => 1 },
      });
      assert.equal(result[0].scheduled, candidate.expectedScheduled, candidate.name);
      assert.equal(scheduled, candidate.expectedScheduled, candidate.name);
    }
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    if (previousBypass === undefined) delete process.env[DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV];
    else process.env[DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV] = previousBypass;
  }
});

test('development weekly timing bypass does not bypass automatic consent eligibility', async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousBypass = process.env[DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV];
  try {
    process.env.NODE_ENV = 'development';
    process.env[DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV] = 'true';
    let generated = 0;
    const result = await runWeeklyGooglePostGeneration({
      now: new Date('2027-01-04T09:30:00.000Z'),
      settingsModel: { find: () => ({ sort: () => ({ limit: () => ({ lean: async () => [{ workspace: 'workspace-consent', googleConnection: 'connection-consent', accountId: 'account-consent', locationId: 'location-consent', postMode: 'AUTOMATIC', automaticPostsEnabled: true, consentStatus: 'NOT_GRANTED', timezone: 'UTC', preferredPostingDays: [1], preferredPostingTimes: ['10:00'], generationLeadTimeMinutes: 1 }] }) }) }) },
      generationService: { weekly: async () => { generated += 1; return []; } },
    });
    assert.deepEqual(result, []);
    assert.equal(generated, 0);
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    if (previousBypass === undefined) delete process.env[DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV];
    else process.env[DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV] = previousBypass;
  }
});

test('generation scheduler processes all settings pages instead of stopping at the first batch', async () => {
  const rows = [
    { _id: '01', workspace: 'workspace-page-1', googleConnection: 'connection-1', accountId: 'account-1', locationId: 'location-1', postMode: 'SUGGESTIONS_ONLY', timezone: 'UTC' },
    { _id: '02', workspace: 'workspace-page-2', googleConnection: 'connection-2', accountId: 'account-2', locationId: 'location-2', postMode: 'SUGGESTIONS_ONLY', timezone: 'UTC' },
    { _id: '03', workspace: 'workspace-page-3', googleConnection: 'connection-3', accountId: 'account-3', locationId: 'location-3', postMode: 'SUGGESTIONS_ONLY', timezone: 'UTC' },
  ];
  const settingsModel = { find: (filter) => ({ sort: () => ({ limit: (size) => ({ lean: async () => rows.filter((row) => !filter._id || row._id > filter._id.$gt).slice(0, size) }) }) }) };
  const generationService = { weekly: async ({ workspace }) => [{ _id: `draft-${workspace}`, scheduledAt: new Date(Date.now() + 3600000), topicType: 'STANDARD' }] };
  const redis = { set: async () => 'OK', eval: async () => 1 };
  const result = await runWeeklyGooglePostGeneration({
    limit: 2,
    settingsModel,
    generationService,
    connectionModel: { findOne: (filter) => ({ select: () => ({ lean: async () => ({ _id: filter._id, user: 'user' }) }) }) },
    linkModel: { findOne: () => ({ select: () => ({ lean: async () => ({ _id: 'link' }) }) }) },
    redis,
  });
  assert.equal(result.length, 3);
  assert.deepEqual(result.map(({ workspace }) => workspace), rows.map(({ workspace }) => workspace));
});

test('one workspace target lookup failure does not stop later workspace generation', async () => {
  const settings = [
    { _id: '01', workspace: 'workspace-bad', googleConnection: 'connection-bad', accountId: 'account', locationId: 'location', postMode: 'SUGGESTIONS_ONLY', timezone: 'UTC' },
    { _id: '02', workspace: 'workspace-good', googleConnection: 'connection-good', accountId: 'account', locationId: 'location', postMode: 'SUGGESTIONS_ONLY', timezone: 'UTC' },
  ];
  const result = await runWeeklyGooglePostGeneration({
    settingsModel: { find: () => ({ sort: () => ({ limit: () => ({ lean: async () => settings }) }) }) },
    connectionModel: {
      findOne: (filter) => {
        if (filter._id === 'connection-bad') {
          throw Object.assign(new Error('database unavailable'), { code: 'DB_DOWN' });
        }
        return { select: () => ({ lean: async () => ({ user: 'user-good' }) }) };
      },
    },
    linkModel: { findOne: () => ({ select: () => ({ lean: async () => ({ _id: 'link' }) }) }) },
    generationService: { weekly: async () => [{ _id: 'generated-draft', scheduledAt: new Date(Date.now() + 3600000), topicType: 'STANDARD' }] },
    redis: { set: async () => 'OK', eval: async () => 1 },
    logger: { info() {}, warn() {} },
  });
  assert.deepEqual(result.map(({ status, reasonCode, workspace }) => ({ status, reasonCode, workspace })), [
    { status: 'FAILED', reasonCode: 'target_validation_failed', workspace: 'workspace-bad' },
    { status: 'COMPLETED', reasonCode: undefined, workspace: 'workspace-good' },
  ]);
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

test('generation scheduler passes its execution time and lead time to the generation stage', async () => {
  const executionAt = new Date('2027-01-04T10:00:00.000Z');
  let received;
  const result = await runWeeklyGooglePostGeneration({
    now: executionAt,
    generationLeadTimeMs: 2 * 60 * 60 * 1000,
    settingsModel: { find: () => ({ sort: () => ({ limit: () => ({ lean: async () => [{ workspace: 'workspace-time', googleConnection: 'connection-time', accountId: 'account', locationId: 'location', postMode: 'SUGGESTIONS_ONLY', timezone: 'UTC' }] }) }) }) },
    connectionModel: { findOne: () => ({ select: () => ({ lean: async () => ({ user: 'user-time' }) }) }) },
    linkModel: { findOne: () => ({ select: () => ({ lean: async () => ({ _id: 'link-time' }) }) }) },
    generationService: { weekly: async (input) => { received = input; return []; } },
    redis: { set: async () => 'OK', eval: async () => 1 },
  });
  assert.equal(received.now.toISOString(), executionAt.toISOString());
  assert.equal(received.leadTimeMs, 2 * 60 * 60 * 1000);
  assert.equal(result[0].status, 'NO_DUE_SLOTS');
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
    const service = createGooglePostGenerationService({ gemini: { model: 'mock', generate: async () => JSON.stringify({ content: 'Weekly update' }) }, brandingLoader: async () => ({ businessName: 'Test business', businessAddress: '12 Test Street', logoBuffer: validWorkspaceLogo, logoMimeType: 'image/png' }), weeklyModel: testWeeklyModel() });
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

test('concurrent weekly draft generation reuses the unique slot draft after a duplicate-key race', async () => {
  const { createGooglePostGenerationService, generationSlotKey } = await import('../services/googlePostGenerationService.js');
  const Draft = (await import('../models/ContentDraft.js')).default;
  const Business = (await import('../models/Business.js')).default;
  const originalFindOne = Draft.findOne;
  const originalCreate = Draft.create;
  const originalBusinessFindById = Business.findById;
  const scheduledAt = new Date('2027-02-02T10:00:00.000Z');
  const scope = { workspace: 'workspace-id', googleConnection: 'connection-id', accountId: 'account-id', locationId: 'location-id', scheduledAt, topicType: 'STANDARD' };
  const slotKey = generationSlotKey(scope);
  let stored;
  Draft.findOne = (filter) => ({ lean: async () => stored && (filter.generationSlotKey === stored.generationSlotKey || String(filter.scheduledAt) === String(stored.scheduledAt)) ? stored : null });
  Draft.create = async (value) => {
    if (stored) throw Object.assign(new Error('duplicate key'), { code: 11000 });
    stored = { _id: 'one-draft', ...value };
    return stored;
  };
  Business.findById = () => ({ select: () => ({ lean: async () => ({ businessName: 'Verified Test Business', owner: 'owner' }) }) });
  try {
    const service = createGooglePostGenerationService({ gemini: { model: 'mock', generate: async () => JSON.stringify({ content: 'A unique weekly update' }) } });
    const input = { ...scope, type: 'STANDARD', timezone: 'UTC', category: 'updates', userId: 'user', slotKey };
    const results = await Promise.all([service.generate(input), service.generate(input)]);
    assert.equal(results[0]._id, 'one-draft');
    assert.equal(results[1]._id, 'one-draft');
    assert.equal(results[0].generationSlotKey, slotKey);
  } finally {
    Draft.findOne = originalFindOne;
    Draft.create = originalCreate;
    Business.findById = originalBusinessFindById;
  }
});

test('ContentDraft has a sparse unique database index for scheduled generation slots', async () => {
  const Draft = (await import('../models/ContentDraft.js')).default;
  const index = Draft.schema.indexes().find(([keys]) => keys.generationSlotKey === 1);
  assert.ok(index);
  assert.equal(index[1].unique, true);
  assert.equal(index[1].sparse, true);
  const { ensureGooglePostGenerationIndexes } = await import('../services/googlePostGenerationService.js');
  const createIndex = Draft.collection.createIndex;
  Draft.collection.createIndex = async (...args) => { assert.deepEqual(args, [{ generationSlotKey: 1 }, { unique: true, sparse: true }]); return 'generationSlotKey_1'; };
  try { assert.equal(await ensureGooglePostGenerationIndexes(), 'generationSlotKey_1'); }
  finally { Draft.collection.createIndex = createIndex; }
});

test('AI generation prompt uses verified Google profile category, description, location and services', async () => {
  const { createGooglePostGenerationService } = await import('../services/googlePostGenerationService.js');
  const Draft = (await import('../models/ContentDraft.js')).default;
  const Business = (await import('../models/Business.js')).default;
  const originalCreate = Draft.create;
  const originalBusinessFindById = Business.findById;
  let prompt;
  Draft.create = async (value) => ({ _id: 'context-draft', ...value });
  Business.findById = () => ({ select: () => ({ lean: async () => ({ businessName: 'Verified Test Business', owner: 'owner' }) }) });
  try {
    const service = createGooglePostGenerationService({
      gemini: { model: 'mock', generate: async (value) => { prompt = value; return JSON.stringify({ content: 'A factual update' }); } },
      businessContextLoader: async () => ({
        title: 'Main location',
        categories: { primaryCategory: { displayName: 'Bakery' } },
        profile: { description: 'Independent bakery serving the neighborhood.' },
        storefrontAddress: { addressLines: ['12 Main Street'], locality: 'Sampletown' },
        serviceItems: [{ freeFormServiceItem: { label: 'Custom cakes' } }],
      }),
    });
    await service.generate({ workspace: 'workspace', googleConnection: 'connection', accountId: 'account', locationId: 'location', category: 'seasonal', userId: 'user' });
    assert.match(prompt, /Bakery/);
    assert.match(prompt, /Independent bakery serving the neighborhood/);
    assert.match(prompt, /Main location/);
    assert.match(prompt, /Custom cakes/);
    assert.match(prompt, /do not infer missing services, products, events, offers/i);
  } finally {
    Draft.create = originalCreate;
    Business.findById = originalBusinessFindById;
  }
});

test('Google Post keyword context uses the scoped Analytics location and one bounded page', async () => {
  const { createGooglePostKeywordContextLoader } = await import('../services/googlePostGenerationService.js');
  const calls = [];
  const loader = createGooglePostKeywordContextLoader({
    now: () => new Date('2026-12-16T00:00:00.000Z'),
    connectionService: {
      withAccessToken: async (userId, operation, options) => {
        assert.equal(userId, 'user-1');
        assert.deepEqual(options, { workspace: 'workspace-1', connectionId: 'connection-1' });
        return { data: await operation('scoped-token') };
      },
    },
    performanceClient: {
      keywords: async (...args) => {
        calls.push(args);
        return { searchKeywordsCounts: [{ searchKeyword: 'custom cakes', insightsValue: { value: '12' } }], nextPageToken: 'ignored-after-first-page' };
      },
    },
  });
  const keywords = await loader({ userId: 'user-1', workspace: 'workspace-1', connectionId: 'connection-1', accountId: 'account-1', locationId: 'location-1', timezone: 'Asia/Kolkata' });
  assert.deepEqual(keywords, [{ keyword: 'custom cakes', value: '12', threshold: null }]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 4), ['scoped-token', 'locations/location-1', '2026-11-01', '2026-11-30']);
  assert.equal(calls[0][4].pageSize, 100);
});

test('manual and automatic Google Post generation use relevant keywords once without stuffing', async () => {
  const { createGooglePostGenerationService, selectRelevantGoogleKeywords } = await import('../services/googlePostGenerationService.js');
  const Draft = (await import('../models/ContentDraft.js')).default;
  const Business = (await import('../models/Business.js')).default;
  const originalCreate = Draft.create;
  const originalFindOne = Draft.findOne;
  const originalBusinessFindById = Business.findById;
  const prompts = [];
  let keywordLoads = 0;
  Draft.create = async (value) => ({ _id: `keyword-draft-${prompts.length}`, ...value });
  Draft.findOne = () => ({ lean: async () => null });
  Business.findById = () => ({ select: () => ({ lean: async () => ({ businessName: 'Verified Test Business', owner: 'owner' }) }) });
  try {
    assert.deepEqual(
      selectRelevantGoogleKeywords([
        { keyword: 'custom cakes', value: '12' },
        { keyword: 'custom cakes', value: '99' },
        { keyword: 'bakery near me', value: '8' },
        { keyword: 'plumbing services', value: '100' },
      ], ['Bakery', 'Custom cakes']),
      ['custom cakes', 'bakery near me'],
    );
    const service = createGooglePostGenerationService({
      gemini: { model: 'mock', generate: async (prompt) => { prompts.push(prompt); return JSON.stringify({ content: 'A factual update' }); } },
      businessContextLoader: async () => ({ title: 'Main location', categories: { primaryCategory: { displayName: 'Bakery' } }, profile: { description: 'Independent bakery serving the neighborhood.' }, serviceItems: [{ freeFormServiceItem: { label: 'Custom cakes' } }] }),
      keywordContextLoader: async (scope) => { keywordLoads += 1; assert.equal(scope.workspace, 'workspace'); assert.equal(scope.connectionId, 'connection'); assert.equal(scope.locationId, 'location'); return [{ keyword: 'custom cakes', value: '12' }, { keyword: 'bakery near me', value: '8' }, { keyword: 'plumbing services', value: '100' }]; },
      brandingLoader: async () => ({ businessName: 'Verified Test Business', businessAddress: '12 Test Street', logoBuffer: validWorkspaceLogo, logoMimeType: 'image/png' }),
      weeklyModel: testWeeklyModel(),
    });
    await service.generate({ workspace: 'workspace', googleConnection: 'connection', accountId: 'account', locationId: 'location', category: 'seasonal', userId: 'user' });
    const generated = await service.weekly({ workspace: 'workspace', googleConnection: 'connection', accountId: 'account', locationId: 'location', settings: { postingFrequency: 'WEEKLY', preferredPostingDays: [1], preferredPostingTimes: ['10:00'], timezone: 'UTC', enabledContentCategories: ['seasonal'] }, userId: 'user', now: new Date('2027-01-04T00:00:00.000Z'), leadTimeMs: 24 * 60 * 60 * 1000 });
    assert.equal(generated.length, 1);
    assert.equal(prompts.length, 2);
    assert.equal(keywordLoads, 1);
    for (const prompt of prompts) {
      assert.match(prompt, /Relevant Google search phrases/);
      assert.match(prompt, /\["custom cakes","bakery near me"\]/);
      assert.doesNotMatch(prompt, /plumbing services/);
      assert.match(prompt, /at most one or two phrases naturally/i);
    }
  } finally {
    Draft.create = originalCreate;
    Draft.findOne = originalFindOne;
    Business.findById = originalBusinessFindById;
  }
});

test('unavailable or irrelevant Google keywords preserve the existing generation prompt', async () => {
  const { createGooglePostGenerationService } = await import('../services/googlePostGenerationService.js');
  const Draft = (await import('../models/ContentDraft.js')).default;
  const Business = (await import('../models/Business.js')).default;
  const originalCreate = Draft.create;
  const originalBusinessFindById = Business.findById;
  const prompts = [];
  Draft.create = async (value) => ({ _id: 'fallback-draft', ...value });
  Business.findById = () => ({ select: () => ({ lean: async () => ({ businessName: 'Fallback Business', owner: 'owner' }) }) });
  try {
    const input = { workspace: 'workspace', googleConnection: 'connection', accountId: 'account', locationId: 'location', type: 'STANDARD', category: 'general', userId: 'user' };
    const withoutKeywords = createGooglePostGenerationService({ gemini: { model: 'mock', generate: async (prompt) => { prompts.push(prompt); return JSON.stringify({ content: 'A factual update' }); } } });
    const withIrrelevantKeywords = createGooglePostGenerationService({ gemini: { model: 'mock', generate: async (prompt) => { prompts.push(prompt); return JSON.stringify({ content: 'A factual update' }); } }, keywordContextLoader: async () => [{ keyword: 'unrelated plumbing service', value: '50' }] });
    const withUnavailableKeywords = createGooglePostGenerationService({ gemini: { model: 'mock', generate: async (prompt) => { prompts.push(prompt); return JSON.stringify({ content: 'A factual update' }); } }, keywordContextLoader: async () => { throw Object.assign(new Error('analytics unavailable'), { code: 'analytics_unavailable' }); }, logger: { warn: () => {} } });
    await withoutKeywords.generate(input);
    await withIrrelevantKeywords.generate(input);
    await withUnavailableKeywords.generate(input);
    assert.equal(prompts[0], prompts[1]);
    assert.equal(prompts[1], prompts[2]);
  } finally {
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

test('December 15 13:05 Asia/Kolkata is due before publication and is not a NO_DUE_SLOTS case', async () => {
  const { weeklyGenerationSlots } = await import('../services/googlePostGenerationService.js');
  const slots = weeklyGenerationSlots({ postingFrequency: 'WEEKLY', timezone: 'Asia/Kolkata', preferredPostingDays: [0, 1, 2, 3, 4, 5, 6], preferredPostingTimes: ['13:05'] }, new Date('2026-12-15T07:13:00.000Z'), 24 * 60 * 60 * 1000);
  assert.equal(slots.length, 1);
  assert.equal(slots[0].scheduledAt.toISOString(), '2026-12-15T07:35:00.000Z');
  assert.equal(slots[0].generationAt.toISOString(), '2026-12-14T07:35:00.000Z');
});

test('Dec 30 2026 at 14:52 Asia/Kolkata returns the 14:57 slot with a 15-minute lead', async () => {
  const { weeklyGenerationSlots } = await import('../services/googlePostGenerationService.js');
  const settings = {
    postingFrequency: 'WEEKLY',
    preferredPostingDays: [3],
    preferredPostingTimes: ['14:57'],
    timezone: 'Asia/Kolkata',
    generationLeadTimeMinutes: 15,
  };
  const now = new Date('2026-12-30T09:22:00.000Z');
  const slots = weeklyGenerationSlots(settings, now);
  assert.equal(new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short' }).format(now), 'Wed');
  assert.equal(slots.length, 1);
  assert.equal(slots[0].scheduledAt.toISOString(), '2026-12-30T09:27:00.000Z');
  assert.equal(slots[0].generationAt.toISOString(), '2026-12-30T09:12:00.000Z');
  assert.equal(slots[0].generationAt <= now, true);
  assert.equal(slots[0].scheduledAt > now, true);
});
