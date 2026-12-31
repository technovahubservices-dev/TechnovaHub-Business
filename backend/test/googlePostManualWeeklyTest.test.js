import assert from 'node:assert/strict';
import test from 'node:test';
import { createGooglePostManualWeeklyTestController } from '../controllers/googlePostGenerationController.js';
import { createGooglePostGenerationService, generationSlotKey } from '../services/googlePostGenerationService.js';
import Business from '../models/Business.js';
import ContentDraft from '../models/ContentDraft.js';

const scope = { connectionId: 'connection-1', accountId: 'account-1', locationId: 'location-1' };
const request = (role = 'administrator') => ({ body: scope, query: {}, tenant: { businessId: '507f1f77bcf86cd799439701', role }, user: { _id: '507f1f77bcf86cd799439702' } });
const response = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } });

test('manual weekly test is disabled by default and does not call generation', async () => {
  let calls = 0;
  const controller = createGooglePostManualWeeklyTestController({ service: { generate: async () => { calls += 1; } }, enabled: () => false, resolveScope: async () => true });
  const result = response();
  await controller(request(), result);
  assert.equal(result.statusCode, 404);
  assert.equal(result.body.code, 'manual_weekly_test_disabled');
  assert.equal(calls, 0);
});

test('ordinary members cannot use the enabled manual weekly test', async () => {
  let calls = 0;
  const controller = createGooglePostManualWeeklyTestController({ service: { generate: async () => { calls += 1; } }, enabled: () => true, resolveScope: async () => true });
  const result = response();
  await controller(request('team_member'), result);
  assert.equal(result.statusCode, 403);
  assert.equal(result.body.code, 'admin_required');
  assert.equal(calls, 0);
});

test('enabled manual weekly test is one-time per selected Google target and remains draft-only', async () => {
  const inputs = [];
  const rows = new Map();
  const audits = [];
  const controller = createGooglePostManualWeeklyTestController({
    service: { generate: async (input) => { inputs.push(input); return { _id: `draft-${inputs.length}`, status: 'DRAFT', approvalStatus: 'PENDING', mediaAsset: 'media-1' }; } },
    settingsModel: { findOne: () => ({ lean: async () => ({ timezone: 'Asia/Kolkata', enabledContentCategories: ['updates'] }) }) },
    resolveScope: async () => true,
    manualTestModel: { findOne: (filter) => ({ lean: async () => rows.get(`${filter.workspace}:${filter.generationSlotKey}`) || null }) },
    auditRecorder: async (event) => { audits.push(event); if (event.action.endsWith('started')) rows.set(`${event.workspace}:${event.resourceId}`, { _id: 'manual-test-claim' }); },
    enabled: () => true,
  });
  const first = response(); const second = response();
  await controller(request(), first); await controller(request(), second);
  assert.equal(first.statusCode, 201);
  assert.equal(second.statusCode, 409);
  assert.equal(second.body.code, 'manual_weekly_test_already_used');
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].manualWeeklyTest, true);
  assert.equal(inputs[0].brandingMode, 'ONE_TIME_TEST');
  assert.equal(first.body.draft.status, 'DRAFT');
  assert.equal(first.body.draft.approvalStatus, 'PENDING');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(audits.map((event) => event.action), ['google_post.manual_weekly_test_started', 'google_post.manual_weekly_test_completed']);
});

test('development owner weekly automation test uses one deterministic run, bypasses application quota and remains draft-only', async () => {
  const inputs = [];
  const requestOwner = request('business_owner');
  const chain = (value) => ({ select() { return this; }, lean: async () => value });
  const controller = createGooglePostManualWeeklyTestController({
    service: { generate: async (input) => { inputs.push(input); return { _id: 'draft-automation-test', status: 'DRAFT', approvalStatus: 'PENDING', mediaAsset: 'image-1' }; } },
    ownerOnly: true,
    enabled: () => true,
    isAuthorized: () => true,
    businessModel: { findById: () => chain({ owner: requestOwner.user._id }) },
    settingsModel: { findOne: () => chain({ postingFrequency: 'WEEKLY', timezone: 'Asia/Kolkata', enabledContentCategories: ['updates'] }) },
    manualTestModel: { findOne: () => chain(null) },
    draftModel: { findOne: () => chain(null) },
    resolveScope: async () => true,
    auditRecorder: async () => {},
  });
  const result = response();
  await controller(requestOwner, result);
  assert.equal(result.statusCode, 201);
  assert.equal(result.body.testRunId, 'weekly-automation-test:v1');
  assert.equal(result.body.publicationCreated, false);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].manualWeeklyTest, true);
  assert.equal(inputs[0].testingQuotaBypass, true);
  assert.equal(inputs[0].brandingMode, 'ONE_TIME_TEST');
  assert.equal(inputs[0].slotKey, generationSlotKey({ workspace: requestOwner.tenant.businessId, googleConnection: scope.connectionId, accountId: scope.accountId, locationId: scope.locationId, scheduledAt: new Date(0), topicType: 'weekly-automation-test:v1' }));
});

test('development weekly automation test is owner-only', async () => {
  const controller = createGooglePostManualWeeklyTestController({
    service: { generate: async () => { throw new Error('must not generate'); } },
    ownerOnly: true,
    enabled: () => true,
    businessModel: { findById: () => ({ select() { return this; }, lean: async () => ({ owner: 'different-owner' }) }) },
    resolveScope: async () => true,
  });
  const result = response();
  await controller(request('administrator'), result);
  assert.equal(result.statusCode, 403);
  assert.equal(result.body.code, 'owner_required');
});

function inMemoryClaimModel() {
  const rows = new Map();
  return {
    findOneAndUpdate: (filter, update) => ({ lean: async () => {
      const key = filter._id || `${filter.workspace}:${filter.weekKey}`;
      let row = rows.get(key);
      if (!row && update.$setOnInsert) {
        row = { _id: key, ...update.$setOnInsert, textState: 'NOT_STARTED', imageState: 'NOT_STARTED', textAttempts: 0, imageAttempts: 0 };
        rows.set(key, row);
      }
      if (!row) return null;
      const stateField = filter.textState ? 'textState' : filter.imageState ? 'imageState' : null;
      if (stateField && row[stateField] !== filter[stateField]) return null;
      if (filter._id && filter._id !== row._id) return null;
      if (update.$set) Object.assign(row, update.$set);
      if (update.$inc) for (const [field, amount] of Object.entries(update.$inc)) row[field] = (row[field] || 0) + amount;
      return { ...row };
    } }),
    findById: (id) => ({ lean: async () => [...rows.values()].find((row) => row._id === id) || null }),
    snapshot: () => [...rows.values()].map((row) => ({ ...row })),
  };
}

test('manual weekly claims are independent while the normal weekly model remains unused', async (t) => {
  const chain = (value) => ({ select() { return this; }, lean: async () => value });
  t.mock.method(Business, 'findById', () => chain({ businessName: 'Test Business', owner: '507f1f77bcf86cd799439702' }));
  t.mock.method(ContentDraft, 'findOne', () => chain(null));
  t.mock.method(ContentDraft, 'create', async (value) => ({ _id: 'draft-manual', ...value }));
  const manualModel = inMemoryClaimModel();
  const normalModel = { findOneAndUpdate: async () => { throw new Error('normal weekly claim must not run'); }, findById: async () => null };
  const service = createGooglePostGenerationService({
    weeklyModel: normalModel,
    manualWeeklyModel: manualModel,
    gemini: { model: 'gemini-test', generate: async () => JSON.stringify({ title: 'Test', content: 'A manual weekly test.', imageDescription: 'A useful business visual.' }) },
    imageGenerator: { configured: false, generate: async () => { throw new Error('image provider should be disabled'); } },
    driveMediaService: null,
    mediaModel: { findOne: () => ({ lean: async () => null }) },
  });
  const base = { workspace: '507f1f77bcf86cd799439701', googleConnection: '507f1f77bcf86cd799439703', accountId: 'account-1', locationId: 'location-1', userId: '507f1f77bcf86cd799439702', timezone: 'UTC', weeklyWeekKey: '2026-W53', manualWeeklyTest: true, brandingMode: 'ONE_TIME_TEST' };
  const draft = await service.generate({ ...base, slotKey: 'manual-slot-1' });
  assert.equal(draft.status, 'DRAFT');
  assert.equal(manualModel.snapshot().length, 1);
  assert.equal(manualModel.snapshot()[0].textState, 'COMPLETED');
});
