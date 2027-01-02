import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FAILED_DECEMBER_WEEKLY_SLOT,
  recoverDecemberWeeklySlot,
  validateDecemberWeeklyRecovery,
} from '../services/googlePostWeeklyRecoveryService.js';
import { generationSlotKey } from '../services/googlePostGenerationService.js';
import {
  PRODUCTION_AI_QUOTA_TEST_EXPIRES_ENV,
  PRODUCTION_AI_QUOTA_TEST_MODE_ENV,
  PRODUCTION_AI_QUOTA_TEST_OWNER_ENV,
  PRODUCTION_AI_QUOTA_TEST_WORKSPACE_ENV,
} from '../config/development.js';

const workspace = '507f1f77bcf86cd799439011';
const owner = '507f1f77bcf86cd799439012';
const connection = '507f1f77bcf86cd799439013';
const accountId = 'accounts/123';
const locationId = 'locations/456';
const slotKey = generationSlotKey({ workspace, googleConnection: connection, accountId, locationId, scheduledAt: FAILED_DECEMBER_WEEKLY_SLOT.scheduledAt, topicType: 'STANDARD' });

const query = (value) => ({ select() { return this; }, lean: async () => value });

function models(overrides = {}) {
  const business = { owner, members: [] };
  const targetConnection = { _id: connection, workspace, user: owner };
  const settings = {
    workspace, googleConnection: connection, accountId, locationId,
    postingFrequency: 'WEEKLY', postMode: 'AUTOMATIC', automaticPostsEnabled: true,
    timezone: 'Asia/Kolkata', enabledContentCategories: ['general'],
    consentStatus: 'GRANTED', consentVersion: 'v1', consentAcceptedAt: new Date('2026-01-01T00:00:00.000Z'),
  };
  const link = { _id: 'link-1' };
  const weekly = { _id: 'weekly-1', workspace, weekKey: '2026-W53', generationSlotKey: slotKey, textState: 'UNCERTAIN', imageState: 'NOT_STARTED' };
  return {
    businessModel: { findById: () => query(overrides.business || business) },
    connectionModel: { findOne: () => query(overrides.connection || targetConnection) },
    settingsModel: { findOne: () => query(overrides.settings || settings) },
    linkModel: { findOne: () => query(overrides.link === undefined ? link : overrides.link) },
    weeklyModel: { findOne: () => query(overrides.weekly === undefined ? weekly : overrides.weekly) },
    manualModel: { findOne: () => query(overrides.manual || null) },
    draftModel: { findOne: () => query(overrides.draft || null) },
    mediaModel: { findOne: () => query(overrides.media || null) },
    operationModel: { findOne: () => query(overrides.operation || null) },
  };
}

function env({ enabled = true, expiresAt = '2027-01-01T00:00:00.000Z', targetWorkspace = workspace, targetOwner = owner } = {}) {
  const previous = new Map([
    ['NODE_ENV', process.env.NODE_ENV],
    [PRODUCTION_AI_QUOTA_TEST_MODE_ENV, process.env[PRODUCTION_AI_QUOTA_TEST_MODE_ENV]],
    [PRODUCTION_AI_QUOTA_TEST_WORKSPACE_ENV, process.env[PRODUCTION_AI_QUOTA_TEST_WORKSPACE_ENV]],
    [PRODUCTION_AI_QUOTA_TEST_OWNER_ENV, process.env[PRODUCTION_AI_QUOTA_TEST_OWNER_ENV]],
    [PRODUCTION_AI_QUOTA_TEST_EXPIRES_ENV, process.env[PRODUCTION_AI_QUOTA_TEST_EXPIRES_ENV]],
  ]);
  process.env.NODE_ENV = 'production';
  if (enabled) process.env[PRODUCTION_AI_QUOTA_TEST_MODE_ENV] = 'true'; else delete process.env[PRODUCTION_AI_QUOTA_TEST_MODE_ENV];
  process.env[PRODUCTION_AI_QUOTA_TEST_WORKSPACE_ENV] = targetWorkspace;
  process.env[PRODUCTION_AI_QUOTA_TEST_OWNER_ENV] = targetOwner;
  process.env[PRODUCTION_AI_QUOTA_TEST_EXPIRES_ENV] = expiresAt;
  return () => previous.forEach((value, key) => value === undefined ? delete process.env[key] : process.env[key] = value);
}

const baseInput = (extra = {}) => ({ workspace, googleConnection: connection, accountId, locationId, slotKey, actorId: owner, now: new Date('2026-12-31T07:00:00.000Z'), ...models(), ...extra });

test('valid recovery calls the existing generation service once and never creates publication', async () => {
  const restore = env();
  try {
    const calls = [];
    const result = await recoverDecemberWeeklySlot({ ...baseInput(), generationService: { generate: async (input) => { calls.push(input); return { _id: 'draft-1' }; } } });
    assert.equal(result.status, 'GENERATED');
    assert.equal(result.publicationCreated, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].testingQuotaBypass, true);
    assert.equal(calls[0].slotKey, slotKey);
    assert.equal(calls[0].automaticWeekly, true);
    assert.equal(calls[0].weeklyWeekKey, '2026-W53');
    assert.equal(calls[0].brandingMode, 'WEEKLY_COMPLETE_POSTER');
  } finally { restore(); }
});

test('recovery propagates missing branding before Gemini and never falls back to Sharp', async () => {
  const restore = env();
  try {
    let calls = 0;
    await assert.rejects(() => recoverDecemberWeeklySlot({ ...baseInput(), generationService: { generate: async (input) => { calls += 1; assert.equal(input.brandingMode, 'WEEKLY_COMPLETE_POSTER'); throw Object.assign(new Error('Workspace branding and business address are required for complete-poster generation.'), { code: 'weekly_complete_poster_branding_unavailable', status: 409 }); } } }), (error) => error.code === 'weekly_complete_poster_branding_unavailable');
    assert.equal(calls, 1);
  } finally { restore(); }
});

test('recovery propagates Image Edit failure without invoking a legacy composition fallback', async () => {
  const restore = env();
  try {
    let calls = 0;
    await assert.rejects(() => recoverDecemberWeeklySlot({ ...baseInput(), generationService: { generate: async (input) => { calls += 1; assert.equal(input.brandingMode, 'WEEKLY_COMPLETE_POSTER'); throw Object.assign(new Error('Image Edit unavailable'), { code: 'openai_image_unavailable', status: 503 }); } } }), (error) => error.code === 'openai_image_unavailable');
    assert.equal(calls, 1);
  } finally { restore(); }
});

test('the recovery target keeps the 15-minute generation lead time separate from publication time', () => {
  assert.equal(FAILED_DECEMBER_WEEKLY_SLOT.generationAt.toISOString(), '2026-12-31T06:41:00.000Z');
  assert.equal(FAILED_DECEMBER_WEEKLY_SLOT.scheduledAt.toISOString(), '2026-12-31T06:56:00.000Z');
  assert.equal(FAILED_DECEMBER_WEEKLY_SLOT.scheduledAt.getTime() - FAILED_DECEMBER_WEEKLY_SLOT.generationAt.getTime(), 15 * 60 * 1000);
});

test('a duplicate retry with an existing draft is deduplicated without provider work', async () => {
  const restore = env();
  try {
    let calls = 0;
    const result = await recoverDecemberWeeklySlot({ ...baseInput({ draftModel: { findOne: () => query({ _id: 'draft-1' }) } }), generationService: { generate: async () => { calls += 1; } } });
    assert.equal(result.status, 'DEDUPLICATED');
    assert.equal(calls, 0);
  } finally { restore(); }
});

test('wrong workspace, wrong owner, expired mode and disabled mode fail closed', async () => {
  for (const setup of [
    { targetWorkspace: '507f1f77bcf86cd799439099' },
    { targetOwner: '507f1f77bcf86cd799439099' },
    { expiresAt: '2026-12-30T00:00:00.000Z' },
    { enabled: false },
  ]) {
    const restore = env(setup);
    try {
      await assert.rejects(() => validateDecemberWeeklyRecovery(baseInput()), (error) => error.code === 'weekly_recovery_test_mode_inactive');
    } finally { restore(); }
  }
});

test('recovery requires an eligible failed claim and exact slot identity', async () => {
  const restore = env();
  try {
    await assert.rejects(() => validateDecemberWeeklyRecovery(baseInput({ weeklyModel: { findOne: () => query({ textState: 'COMPLETED' }) } })), (error) => error.code === 'weekly_recovery_claim_not_eligible');
    await assert.rejects(() => validateDecemberWeeklyRecovery(baseInput({ slotKey: `${slotKey}-other` })), (error) => error.code === 'weekly_recovery_slot_mismatch');
    const generationLeadSlotKey = generationSlotKey({ workspace, googleConnection: connection, accountId, locationId, scheduledAt: FAILED_DECEMBER_WEEKLY_SLOT.generationAt, topicType: 'STANDARD' });
    assert.notEqual(generationLeadSlotKey, slotKey);
    await assert.rejects(() => validateDecemberWeeklyRecovery(baseInput({ slotKey: generationLeadSlotKey })), (error) => error.code === 'weekly_recovery_slot_mismatch');
  } finally { restore(); }
});

test('existing image and publication operation block recovery', async () => {
  const restore = env();
  try {
    await assert.rejects(() => validateDecemberWeeklyRecovery(baseInput({ mediaModel: { findOne: () => query({ _id: 'image-1' }) } })), (error) => error.code === 'weekly_recovery_image_exists');
    await assert.rejects(() => validateDecemberWeeklyRecovery(baseInput({ operationModel: { findOne: () => query({ _id: 'operation-1' }) } })), (error) => error.code === 'weekly_recovery_publication_exists');
  } finally { restore(); }
});

test('non-owner administrators may authorize the request, but the production bypass remains owner-scoped', async () => {
  const administrator = '507f1f77bcf86cd799439014';
  const restore = env();
  try {
    const result = await validateDecemberWeeklyRecovery(baseInput({ actorId: administrator, businessModel: { findById: () => query({ owner, members: [{ user: administrator, role: 'administrator' }] }) } }));
    assert.equal(result.status, 'READY');
  } finally { restore(); }
});
