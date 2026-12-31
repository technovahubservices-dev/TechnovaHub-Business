import test from 'node:test';
import assert from 'node:assert/strict';
import { createGooglePostWeeklyAutomationTestController } from '../controllers/googlePostWeeklyAutomationTestController.js';

const workspace = '507f1f77bcf86cd799439801';
const owner = '507f1f77bcf86cd799439802';
const request = (userId = owner) => ({ tenant: { businessId: workspace }, user: { _id: userId }, body: { connectionId: 'connection-1', accountId: 'account-1', locationId: 'location-1' }, query: {} });
const response = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } });
const query = (value) => ({ select() { return this; }, lean: async () => value });

function controller(overrides = {}) {
  return createGooglePostWeeklyAutomationTestController({
    businessModel: { findById: () => query({ owner }) },
    connectionModel: { findOne: () => query({ user: owner }) },
    settingsModel: { findOne: () => query({ postMode: 'AUTOMATIC', automaticPostsEnabled: true, publishToGoogle: true, publishToInstagram: true, instagramConnection: 'instagram-1', consentStatus: 'GRANTED', consentVersion: 'v1', consentAcceptedAt: new Date('2026-01-01T00:00:00.000Z') }) },
    enqueue: async (input) => ({ id: `job:${input.workspace}` }),
    resolveScope: async () => true,
    ...overrides,
  });
}

test('production weekly automation trigger is owner-scoped, consent-gated and queues one deterministic test job', async () => {
  let queued;
  const handler = controller({ enqueue: async (input) => { queued = input; return { id: 'job-1' }; } });
  const result = response();
  const previous = { nodeEnv: process.env.NODE_ENV, bypass: process.env.TECHNOVAHUB_DEV_AI_QUOTA_BYPASS, targetWorkspace: process.env.TECHNOVAHUB_DEV_AI_QUOTA_BYPASS_WORKSPACE_ID, targetOwner: process.env.TECHNOVAHUB_DEV_AI_QUOTA_BYPASS_USER_ID };
  process.env.NODE_ENV = 'development';
  process.env.TECHNOVAHUB_DEV_AI_QUOTA_BYPASS = 'true';
  process.env.TECHNOVAHUB_DEV_AI_QUOTA_BYPASS_WORKSPACE_ID = workspace;
  process.env.TECHNOVAHUB_DEV_AI_QUOTA_BYPASS_USER_ID = owner;
  try {
    await handler({ ...request(), body: { connectionId: 'connection-1', accountId: 'account-1', locationId: 'location-1' }, tenant: { businessId: workspace }, user: { _id: owner } }, result);
  } finally {
    if (previous.nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous.nodeEnv;
    if (previous.bypass === undefined) delete process.env.TECHNOVAHUB_DEV_AI_QUOTA_BYPASS; else process.env.TECHNOVAHUB_DEV_AI_QUOTA_BYPASS = previous.bypass;
    if (previous.targetWorkspace === undefined) delete process.env.TECHNOVAHUB_DEV_AI_QUOTA_BYPASS_WORKSPACE_ID; else process.env.TECHNOVAHUB_DEV_AI_QUOTA_BYPASS_WORKSPACE_ID = previous.targetWorkspace;
    if (previous.targetOwner === undefined) delete process.env.TECHNOVAHUB_DEV_AI_QUOTA_BYPASS_USER_ID; else process.env.TECHNOVAHUB_DEV_AI_QUOTA_BYPASS_USER_ID = previous.targetOwner;
  }
  assert.equal(result.statusCode, 202);
  assert.deepEqual(queued, { workspace, googleConnection: 'connection-1', accountId: 'account-1', locationId: 'location-1', timezone: 'UTC', ownerUserId: owner });
  assert.equal(result.body.testRunId, 'weekly-automation-test:v1');
});

test('production weekly automation trigger rejects a non-owner before queueing', async () => {
  let queued = false;
  const handler = controller({ enqueue: async () => { queued = true; return { id: 'job-1' }; } });
  const result = response();
  await handler(request('not-owner'), result);
  assert.equal(result.statusCode, 403);
  assert.equal(result.body.code, 'owner_required');
  assert.equal(queued, false);
});
