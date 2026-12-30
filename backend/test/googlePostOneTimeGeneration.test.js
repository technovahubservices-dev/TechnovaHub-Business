import assert from 'node:assert/strict';
import test from 'node:test';
import { createGooglePostGenerationController } from '../controllers/googlePostGenerationController.js';

const scope = { businessId: '507f1f77bcf86cd799439701', connectionId: '507f1f77bcf86cd799439702', accountId: 'account-1', locationId: 'location-1' };
const request = (body = {}) => ({ body: { ...scope, ...body }, query: {}, tenant: { businessId: scope.businessId }, user: { _id: 'user-1' } });
const response = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } });

test('one-time generation creates one draft and retries safely reuse it', async () => {
  const stored = [];
  const controller = createGooglePostGenerationController(null, null, {
    resolveScope: async () => true,
    settingsModel: { findOne: () => ({ lean: async () => ({ timezone: 'Asia/Kolkata', enabledContentCategories: ['updates'] }) }) },
    draftModel: { findOne: (filter) => ({ lean: async () => stored.find((draft) => draft.generationSlotKey === filter.generationSlotKey) ?? null }) },
    service: { generate: async (input) => { assert.equal(input.brandingMode, 'ONE_TIME_TEST'); const draft = { _id: `draft-${stored.length + 1}`, generationSlotKey: input.slotKey, workspace: input.workspace, googleConnection: input.googleConnection, accountId: input.accountId, locationId: input.locationId, status: 'DRAFT' }; stored.push(draft); return draft; } },
  });
  const first = response(); await controller.test(request(), first);
  const second = response(); await controller.test(request(), second);
  assert.equal(first.statusCode, 201); assert.equal(second.statusCode, 200); assert.equal(second.body.deduplicated, true); assert.equal(stored.length, 1); assert.equal(stored[0].status, 'DRAFT');
});

test('one-time generation returns a safe provider failure without creating a publication operation', async () => {
  let generated = 0;
  const controller = createGooglePostGenerationController(null, null, { resolveScope: async () => true, settingsModel: { findOne: () => ({ lean: async () => ({ timezone: 'UTC' }) }) }, draftModel: { findOne: () => ({ lean: async () => null }) }, service: { generate: async () => { generated += 1; throw Object.assign(new Error('AI unavailable'), { code: 'ai_unavailable', status: 502 }); } } });
  const result = response(); await controller.test(request(), result); assert.equal(result.statusCode, 502); assert.equal(result.body.code, 'ai_unavailable'); assert.equal(generated, 1);
});

test('one-time generation rejects an unlinked or cross-workspace location', async () => {
  const controller = createGooglePostGenerationController(null, null, { resolveScope: async () => false });
  const result = response(); await controller.test(request({ businessId: '507f1f77bcf86cd799439799' }), result); assert.equal(result.statusCode, 403);
});
