import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DEVELOPMENT_PROMOTIONAL_IMAGE_TEST_KEY,
  assertDevelopmentPromotionalImageTestEnvironment,
  createDevelopmentMediaAdapter,
  developmentPromotionalImageTestSlotKey,
  runDevelopmentPromotionalImageGenerationTest,
} from '../services/developmentPromotionalImageGenerationTestService.js';
import { resolveProductionCreativeTestFixture } from '../scripts/runDevelopmentPromotionalImageGenerationTest.js';

const baseEnv = () => ({
  NODE_ENV: 'development',
  TECHNOVAHUB_DEV_PROMOTIONAL_IMAGE_TEST: 'true',
  TECHNOVAHUB_DEV_TEST_REDIS_NAMESPACE: 'technovahub:development:image-test',
  GEMINI_API_KEY: 'development-gemini-key',
  OPENAI_API_KEY: 'development-openai-key',
});

const fixture = {
  user: { _id: '507f1f77bcf86cd799439701' },
  business: { _id: '507f1f77bcf86cd799439702' },
  connection: { _id: '507f1f77bcf86cd799439703' },
  accountId: 'development-account',
  locationId: 'development-location',
};

test('development image test requires exact development mode and explicit flag', () => {
  assert.throws(() => assertDevelopmentPromotionalImageTestEnvironment({ ...baseEnv(), NODE_ENV: 'production' }), /creative testing requires/i);
  assert.throws(() => assertDevelopmentPromotionalImageTestEnvironment({ ...baseEnv(), TECHNOVAHUB_DEV_PROMOTIONAL_IMAGE_TEST: 'false' }), /creative testing requires/i);
});

test('development image test uses only an in-memory test namespace and provider keys', () => {
  assert.equal(assertDevelopmentPromotionalImageTestEnvironment(baseEnv()).namespace, 'technovahub:development:image-test');
  assert.doesNotThrow(() => assertDevelopmentPromotionalImageTestEnvironment({ ...baseEnv(), MONGODB_URI: 'production-uri', REDIS_URL: 'production-redis' }));
});

test('production scope rejects invalid connection IDs before Mongo-backed lookups', async () => {
  await assert.rejects(() => resolveProductionCreativeTestFixture({
    request: { tenant: { businessId: '507f1f77bcf86cd799439701' }, user: { _id: '507f1f77bcf86cd799439702' } },
    models: {
      Business: { findOne: () => ({ select: () => ({ lean: async () => ({ _id: '507f1f77bcf86cd799439701' }) }) }) },
      GooglePostAutomationSettings: { findOne: () => ({ select: () => ({ lean: async () => ({ googleConnection: 'development-promotional-image-test-google-connection', accountId: '123', locationId: '456' }) }) }) },
    },
  }), (error) => error.code === 'creative_testing_google_scope_invalid' && error.status === 409);
});

test('production scope passes only the validated real connection and linked location to the fixture', async () => {
  const calls = [];
  const query = (value) => ({ select: () => ({ lean: async () => value }) });
  const result = await resolveProductionCreativeTestFixture({
    request: { tenant: { businessId: '507f1f77bcf86cd799439701' }, user: { _id: '507f1f77bcf86cd799439702' } },
    models: {
      Business: { findOne: (filter) => { calls.push(['business', filter]); return query({ _id: '507f1f77bcf86cd799439701', owner: '507f1f77bcf86cd799439702' }); } },
      GooglePostAutomationSettings: { findOne: () => query({ googleConnection: '507f1f77bcf86cd799439703', accountId: '123', locationId: '456', timezone: 'Asia/Kolkata' }) },
      GoogleConnection: { findOne: (filter) => { calls.push(['connection', filter]); return query({ _id: '507f1f77bcf86cd799439703' }); } },
      GoogleLocationLink: { findOne: (filter) => { calls.push(['link', filter]); return query({ _id: 'link-1' }); } },
    },
  });
  assert.equal(result.connection._id, '507f1f77bcf86cd799439703');
  assert.equal(result.accountId, '123');
  assert.equal(result.locationId, '456');
  assert.equal(calls.find(([kind]) => kind === 'connection')[1]._id, '507f1f77bcf86cd799439703');
  assert.equal(calls.find(([kind]) => kind === 'link')[1].googleConnection, '507f1f77bcf86cd799439703');
});

test('production creative testing does not require or use the development Redis namespace', () => {
  const result = assertDevelopmentPromotionalImageTestEnvironment({
    NODE_ENV: 'production',
    TECHNOVAHUB_PROD_PROMOTIONAL_IMAGE_TEST: 'true',
    GEMINI_API_KEY: 'production-gemini-key',
    OPENAI_API_KEY: 'production-openai-key',
  });
  assert.equal(result.namespace, undefined);
});

test('development creative testing still requires its development Redis namespace', () => {
  assert.throws(() => assertDevelopmentPromotionalImageTestEnvironment({
    NODE_ENV: 'development',
    TECHNOVAHUB_DEV_PROMOTIONAL_IMAGE_TEST: 'true',
    GEMINI_API_KEY: 'development-gemini-key',
    OPENAI_API_KEY: 'development-openai-key',
  }), /TECHNOVAHUB_DEV_TEST_REDIS_NAMESPACE is required/i);
});

test('development slot is deterministic and distinct from ONE_TIME_TEST', () => {
  const first = developmentPromotionalImageTestSlotKey(fixture);
  const second = developmentPromotionalImageTestSlotKey(fixture);
  const productionShape = `${fixture.business._id}:${fixture.connection._id}:${fixture.accountId}:${fixture.locationId}:1970-01-01T00:00:00.000Z:ONE_TIME_TEST`;
  assert.equal(first, second);
  assert.notEqual(first, productionShape);
  assert.equal(DEVELOPMENT_PROMOTIONAL_IMAGE_TEST_KEY, 'DEVELOPMENT_PROMOTIONAL_IMAGE_TEST_V1');
});

test('first run creates one pending draft and repeated run deduplicates without another provider call', async () => {
  const drafts = [];
  const media = [];
  let providerCalls = 0;
  const draftModel = { findOne: (filter) => ({ lean: async () => drafts.find((item) => item.workspace === filter.workspace && item.generationSlotKey === filter.generationSlotKey) || null }) };
  const mediaModel = { findOne: (filter) => ({ lean: async () => media.find((item) => item._id === filter._id || (item.workspace === filter.workspace && item.generationKey === filter.generationKey)) || null }) };
  const publicationOperationModel = { findOne: () => ({ lean: async () => null }) };
  const generationService = { generate: async (input) => { providerCalls += 1; assert.equal(input.testingQuotaBypass, undefined); const value = { _id: 'draft-1', ...input, generationSlotKey: input.slotKey, status: 'DRAFT', approvalStatus: 'PENDING', mediaAsset: 'media-1' }; drafts.push(value); media.push({ _id: 'media-1', workspace: input.workspace, generationKey: input.slotKey, status: 'PENDING_REVIEW' }); return value; } };
  const first = await runDevelopmentPromotionalImageGenerationTest({ generationService, fixture, draftModel, mediaModel, publicationOperationModel });
  const second = await runDevelopmentPromotionalImageGenerationTest({ generationService, fixture, draftModel, mediaModel, publicationOperationModel });
  assert.equal(first.status, 'GENERATED');
  assert.equal(second.status, 'DEDUPLICATED');
  assert.equal(providerCalls, 1);
  assert.equal(drafts.length, 1);
  assert.equal(media.length, 1);
});

test('a draft from another workspace cannot satisfy the development test slot', async () => {
  const drafts = [{ workspace: 'other-workspace', generationSlotKey: developmentPromotionalImageTestSlotKey(fixture), status: 'DRAFT', approvalStatus: 'PENDING', mediaAsset: 'other-media' }];
  let calls = 0;
  const draftModel = { findOne: (filter) => ({ lean: async () => drafts.find((item) => item.workspace === filter.workspace && item.generationSlotKey === filter.generationSlotKey) || null }) };
  const generationService = { generate: async (input) => { calls += 1; return { _id: 'draft-dev', ...input, status: 'DRAFT', approvalStatus: 'PENDING', mediaAsset: 'media-dev' }; } };
  const mediaModel = { findOne: () => ({ lean: async () => ({ _id: 'media-dev', workspace: fixture.business._id, generationKey: developmentPromotionalImageTestSlotKey(fixture) }) }) };
  const result = await runDevelopmentPromotionalImageGenerationTest({ generationService, fixture, draftModel, mediaModel, publicationOperationModel: { findOne: () => ({ lean: async () => null }) } });
  assert.equal(result.status, 'GENERATED');
  assert.equal(calls, 1);
});

test('development media adapter is idempotent and keeps media pending', async () => {
  const records = [];
  const mediaModel = {
    findOne: (filter) => ({ lean: async () => records.find((item) => item.workspace === filter.workspace && item.generationKey === filter.generationKey) || null }),
    create: async (value) => { const record = { _id: `media-${records.length + 1}`, ...value }; records.push(record); return record; },
  };
  const outputDirectory = await mkdtemp(path.join(os.tmpdir(), 'technovahub-development-image-test-'));
  const adapter = createDevelopmentMediaAdapter({ mediaModel, outputDirectory });
  const input = { buffer: Buffer.from('test-image'), mimeType: 'image/png', filename: 'test.png', generationKey: 'development-slot', generationMetadata: {}, workspaceId: fixture.business._id, connectionId: fixture.connection._id };
  const first = await adapter.uploadGeneratedImage(input);
  const second = await adapter.uploadGeneratedImage(input);
  assert.equal(first.media._id, second.media._id);
  assert.equal(records.length, 1);
  assert.equal(records[0].status, 'PENDING_REVIEW');
  await rm(outputDirectory, { recursive: true, force: true });
});
