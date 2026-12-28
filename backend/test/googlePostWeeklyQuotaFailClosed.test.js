import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Business from '../models/Business.js';
import ContentDraft from '../models/ContentDraft.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import GooglePostWeeklyGeneration from '../models/GooglePostWeeklyGeneration.js';
import { createGooglePostGenerationService } from '../services/googlePostGenerationService.js';
import { claimWeeklyProviderAttempt } from '../services/googlePostWeeklyGenerationGuard.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const scope = { workspace: 'workspace-quota', googleConnection: 'connection-quota', accountId: 'account-quota', locationId: 'location-quota', userId: 'user-quota' };
const chain = (value) => ({ select() { return this; }, sort() { return this; }, limit() { return this; }, lean: async () => value });

function inMemoryWeeklyModel() {
  let row = null;
  const model = {
    findOneAndUpdate: (filter, update) => ({
      lean: async () => {
        if (update.$setOnInsert && !row) {
          row = { _id: 'weekly-quota-1', workspace: filter.workspace, weekKey: filter.weekKey, generationSlotKey: update.$setOnInsert.generationSlotKey, textState: 'NOT_STARTED', imageState: 'NOT_STARTED', textAttempts: 0, imageAttempts: 0 };
        }
        if (!row) return null;
        const stateField = filter.textState ? 'textState' : filter.imageState ? 'imageState' : null;
        if (stateField && row[stateField] !== filter[stateField]) return null;
        if (update.$set) row = { ...row, ...update.$set };
        if (update.$inc) row = { ...row, ...Object.fromEntries(Object.entries(update.$inc).map(([key, value]) => [key, (row[key] || 0) + value])) };
        return { ...row };
      },
    }),
    findById: () => ({ lean: async () => row && { ...row } }),
    snapshot: () => row && { ...row },
  };
  return model;
}

function installDraftMocks(t, { existing = () => null, create = (value) => ({ _id: 'draft-1', ...value }) } = {}) {
  t.mock.method(Business, 'findById', () => chain({ businessName: 'Quota Test Business', owner: 'owner-quota' }));
  t.mock.method(GoogleLocationLink, 'findOne', () => chain(null));
  t.mock.method(ContentDraft, 'find', () => chain([]));
  t.mock.method(ContentDraft, 'findOne', (filter) => chain(existing(filter)));
  t.mock.method(ContentDraft, 'create', async (value) => create(value));
}

function serviceWithProviders({ weeklyModel = inMemoryWeeklyModel(), gemini, imageGenerator, driveMediaService, mediaModel, t } = {}) {
  return createGooglePostGenerationService({
    weeklyModel,
    gemini: gemini || { model: 'gemini-test', generate: async () => JSON.stringify({ content: 'A quota-safe update', imageDescription: 'A verified service visual.' }) },
    imageGenerator: imageGenerator || { configured: false, generate: async () => ({ buffer: png, model: 'image-test' }) },
    driveMediaService: driveMediaService || { uploadGeneratedImage: async () => ({ media: { _id: 'media-quota', status: 'PENDING_REVIEW' } }) },
    ...(mediaModel ? { mediaModel } : {}),
  });
}

function weeklySettings(postMode, day) {
  return {
    postingFrequency: 'WEEKLY',
    postMode,
    automaticPostsEnabled: postMode === 'AUTOMATIC',
    preferredPostingDays: [day],
    preferredPostingTimes: ['10:00'],
    timezone: 'UTC',
    enabledContentCategories: ['updates'],
  };
}

test('service initialized before MongoDB connects enforces the quota after reconnection', async (t) => {
  const previousReadyState = mongoose.connection.readyState;
  mongoose.connection.readyState = 0;
  const row = { _id: 'weekly-reconnect', workspace: scope.workspace, weekKey: '2027-W01', generationSlotKey: 'slot-reconnect', textState: 'NOT_STARTED', imageState: 'NOT_STARTED' };
  t.mock.method(GooglePostWeeklyGeneration, 'findOneAndUpdate', (_filter, update) => ({ lean: async () => { if (update.$set?.textState === 'IN_PROGRESS') row.textState = 'IN_PROGRESS'; if (update.$set?.textState === 'COMPLETED') { row.textState = 'COMPLETED'; row.geminiResponse = update.$set.geminiResponse; } return { ...row }; } }));
  t.mock.method(GooglePostWeeklyGeneration, 'findById', () => ({ lean: async () => ({ ...row }) }));
  installDraftMocks(t);
  let geminiCalls = 0;
  try {
    const service = serviceWithProviders({ weeklyModel: GooglePostWeeklyGeneration, gemini: { model: 'gemini-test', generate: async () => { geminiCalls += 1; return JSON.stringify({ content: 'Reconnected update' }); } } });
    mongoose.connection.readyState = 1;
    await service.generate({ ...scope, scheduledAt: new Date('2027-01-04T10:00:00Z'), slotKey: 'slot-reconnect', automaticWeekly: true, weeklyWeekKey: '2027-W01' });
    assert.equal(geminiCalls, 1);
  } finally {
    mongoose.connection.readyState = previousReadyState;
  }
});

test('database-unavailable recurring generation fails closed before any provider call', async (t) => {
  const previousReadyState = mongoose.connection.readyState;
  mongoose.connection.readyState = 0;
  installDraftMocks(t);
  let geminiCalls = 0;
  let imageCalls = 0;
  try {
    const service = createGooglePostGenerationService({
      gemini: { generate: async () => { geminiCalls += 1; return JSON.stringify({ content: 'must not run' }); } },
      imageGenerator: { configured: true, generate: async () => { imageCalls += 1; return { buffer: png }; } },
      driveMediaService: { uploadGeneratedImage: async () => assert.fail('Drive transfer must not run') },
    });
    await assert.rejects(() => service.generate({ ...scope, scheduledAt: new Date('2027-01-04T10:00:00Z'), slotKey: 'slot-outage', automaticWeekly: true, weeklyWeekKey: '2027-W01' }), (error) => error.code === 'weekly_quota_unavailable' && error.status === 503 && error.retryable === true);
    assert.equal(geminiCalls, 0);
    assert.equal(imageCalls, 0);
  } finally {
    mongoose.connection.readyState = previousReadyState;
  }
});

test('AUTOMATIC and SUGGESTIONS_ONLY recurring modes share one weekly provider allowance', async (t) => {
  const weeklyModel = inMemoryWeeklyModel();
  let geminiCalls = 0;
  let imageCalls = 0;
  let storedDraft;
  installDraftMocks(t, {
    existing: (filter) => filter.scheduledAt && storedDraft && String(filter.scheduledAt) === String(storedDraft.scheduledAt) ? storedDraft : null,
    create: async (value) => { storedDraft = { _id: 'draft-mode-shared', ...value }; return storedDraft; },
  });
  const service = serviceWithProviders({
    weeklyModel,
    gemini: { model: 'gemini-test', generate: async () => { geminiCalls += 1; return JSON.stringify({ content: 'One shared weekly update', imageDescription: 'A verified visual.' }); } },
    imageGenerator: { configured: true, generate: async () => { imageCalls += 1; return { buffer: png, model: 'image-test' }; } },
    mediaModel: { findOne: () => chain(null) },
  });
  const now = new Date('2027-01-03T12:00:00Z');
  const first = await service.weekly({ ...scope, settings: weeklySettings('AUTOMATIC', 1), now, leadTimeMs: 24 * 60 * 60 * 1000 });
  const second = await service.weekly({ ...scope, settings: weeklySettings('SUGGESTIONS_ONLY', 2), now, leadTimeMs: 24 * 60 * 60 * 1000 });
  assert.equal(first.length, 1);
  assert.deepEqual(second, []);
  assert.equal(geminiCalls, 1);
  assert.equal(imageCalls, 1);
});

test('concurrent workers cannot claim Gemini more than once for the same or different slots', async (t) => {
  const weeklyModel = inMemoryWeeklyModel();
  installDraftMocks(t);
  let geminiCalls = 0;
  const service = serviceWithProviders({
    weeklyModel,
    gemini: { generate: async () => { geminiCalls += 1; await new Promise((resolve) => setTimeout(resolve, 20)); return JSON.stringify({ content: 'Concurrent-safe update' }); } },
  });
  const run = (slotKey) => service.generate({ ...scope, scheduledAt: new Date('2027-01-04T10:00:00Z'), slotKey, automaticWeekly: true, weeklyWeekKey: '2027-W01' });
  const results = await Promise.allSettled([run('slot-concurrent-a'), run('slot-concurrent-b')]);
  assert.equal(geminiCalls, 1);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.find((result) => result.status === 'rejected')?.reason.code, 'weekly_generation_already_consumed');
  assert.equal(weeklyModel.snapshot().textAttempts, 1);
});

test('Gemini failure after reservation remains uncertain and retry does not call Gemini again', async (t) => {
  const weeklyModel = inMemoryWeeklyModel();
  installDraftMocks(t);
  let geminiCalls = 0;
  const service = serviceWithProviders({
    weeklyModel,
    gemini: { model: 'gemini-test', generate: async () => { geminiCalls += 1; throw Object.assign(new Error('Gemini timeout'), { code: 'provider_timeout' }); } },
  });
  const input = { ...scope, scheduledAt: new Date('2027-01-04T10:00:00Z'), slotKey: 'slot-gemini-failure', automaticWeekly: true, weeklyWeekKey: '2027-W01' };
  await assert.rejects(() => service.generate(input), (error) => error.code === 'provider_timeout');
  assert.equal(weeklyModel.snapshot().textState, 'UNCERTAIN');
  assert.equal(weeklyModel.snapshot().textAttempts, 1);
  await assert.rejects(() => service.generate(input), (error) => error.code === 'weekly_text_allowance_consumed');
  assert.equal(geminiCalls, 1);
  assert.equal(weeklyModel.snapshot().textState, 'UNCERTAIN');
});

test('OpenAI image failure after reservation remains uncertain and retry does not call image generation again', async (t) => {
  const weeklyModel = inMemoryWeeklyModel();
  installDraftMocks(t);
  let imageCalls = 0;
  const service = serviceWithProviders({
    weeklyModel,
    imageGenerator: { configured: true, generate: async () => { imageCalls += 1; throw Object.assign(new Error('OpenAI image timeout'), { code: 'provider_timeout' }); } },
    mediaModel: { findOne: () => chain(null) },
  });
  const input = { ...scope, scheduledAt: new Date('2027-01-04T10:00:00Z'), slotKey: 'slot-image-failure', automaticWeekly: true, weeklyWeekKey: '2027-W01' };
  await assert.rejects(() => service.generate(input), (error) => error.code === 'provider_timeout');
  assert.equal(weeklyModel.snapshot().imageState, 'UNCERTAIN');
  assert.equal(weeklyModel.snapshot().imageAttempts, 1);
  await assert.rejects(() => service.generate(input), (error) => error.code === 'weekly_image_allowance_consumed');
  assert.equal(imageCalls, 1);
  assert.equal(weeklyModel.snapshot().imageState, 'UNCERTAIN');
});

test('concurrent different slots cannot reserve the weekly IMAGE allowance twice', async () => {
  const weeklyModel = inMemoryWeeklyModel();
  const claims = await Promise.all([
    claimWeeklyProviderAttempt({ workspace: scope.workspace, weekKey: '2027-W01', generationSlotKey: 'slot-image-a', kind: 'IMAGE', model: weeklyModel }),
    claimWeeklyProviderAttempt({ workspace: scope.workspace, weekKey: '2027-W01', generationSlotKey: 'slot-image-b', kind: 'IMAGE', model: weeklyModel }),
  ]);
  assert.equal(claims.filter((claim) => claim.claimed).length, 1);
  assert.equal(weeklyModel.snapshot().imageAttempts, 1);
  assert.equal(weeklyModel.snapshot().imageState, 'IN_PROGRESS');
});

test('successful same-slot image generation is reused without another OpenAI call', async (t) => {
  const weeklyModel = inMemoryWeeklyModel();
  const media = { _id: 'media-reused-weekly', driveFileId: 'drive-reused-weekly', mimeType: 'image/png', source: 'AI_GENERATED', status: 'PENDING_REVIEW', generationMetadata: { model: 'image-test' } };
  let createAttempts = 0;
  installDraftMocks(t, { create: async (value) => { createAttempts += 1; if (createAttempts === 1) throw Object.assign(new Error('draft write failed'), { code: 'draft_write_failed' }); return { _id: 'reused-image-draft', ...value }; } });
  let imageCalls = 0;
  let uploadCalls = 0;
  const service = serviceWithProviders({
    weeklyModel,
    imageGenerator: { configured: true, generate: async () => { imageCalls += 1; return { buffer: png, model: 'image-test' }; } },
    driveMediaService: { uploadGeneratedImage: async () => { uploadCalls += 1; return { media }; } },
    mediaModel: { findOne: (filter) => chain(filter._id ? media : null) },
  });
  const input = { ...scope, scheduledAt: new Date('2027-01-04T10:00:00Z'), slotKey: 'slot-image-retry', automaticWeekly: true, weeklyWeekKey: '2027-W01' };
  await assert.rejects(() => service.generate(input), { code: 'draft_write_failed' });
  const retry = await service.generate(input);
  assert.equal(retry.mediaAsset, media._id);
  assert.equal(imageCalls, 1);
  assert.equal(uploadCalls, 1);
  assert.equal(weeklyModel.snapshot().imageState, 'COMPLETED');
});

test('same-slot retries reuse the persisted Gemini result without another provider call', async (t) => {
  const weeklyModel = inMemoryWeeklyModel();
  installDraftMocks(t, { create: (() => { let attempts = 0; return async (value) => { attempts += 1; if (attempts === 1) throw Object.assign(new Error('draft write failed'), { code: 'draft_write_failed' }); return { _id: 'reused-slot-draft', ...value }; }; })() });
  let geminiCalls = 0;
  const service = serviceWithProviders({ weeklyModel, gemini: { generate: async () => { geminiCalls += 1; return JSON.stringify({ content: 'Persisted weekly result' }); } } });
  await assert.rejects(() => service.generate({ ...scope, scheduledAt: new Date('2027-01-04T10:00:00Z'), slotKey: 'slot-retry', automaticWeekly: true, weeklyWeekKey: '2027-W01' }), { code: 'draft_write_failed' });
  const retry = await service.generate({ ...scope, scheduledAt: new Date('2027-01-04T10:00:00Z'), slotKey: 'slot-retry', automaticWeekly: true, weeklyWeekKey: '2027-W01' });
  assert.equal(retry._id, 'reused-slot-draft');
  assert.equal(geminiCalls, 1);
});

test('manual AI and image generation remain available without weekly quota enforcement', async (t) => {
  const previousReadyState = mongoose.connection.readyState;
  mongoose.connection.readyState = 0;
  installDraftMocks(t);
  let geminiCalls = 0;
  let imageCalls = 0;
  try {
    const service = serviceWithProviders({
      weeklyModel: null,
      gemini: { generate: async () => { geminiCalls += 1; return JSON.stringify({ content: 'Manual update', imageDescription: 'Manual visual.' }); } },
      imageGenerator: { configured: true, generate: async () => { imageCalls += 1; return { buffer: png }; } },
      driveMediaService: { uploadGeneratedImage: async () => ({ media: { _id: 'manual-media', status: 'PENDING_REVIEW' } }) },
    });
    await service.generate({ ...scope, scheduledAt: new Date('2027-01-04T10:00:00Z'), slotKey: 'manual-slot' });
    assert.equal(geminiCalls, 1);
    assert.equal(imageCalls, 1);
  } finally {
    mongoose.connection.readyState = previousReadyState;
  }
});

test('CUSTOM frequency remains rejected for recurring AI generation', async () => {
  const service = createGooglePostGenerationService({ weeklyModel: null, gemini: { generate: async () => assert.fail('Gemini must not run') } });
  await assert.rejects(() => service.weekly({ ...scope, settings: { ...weeklySettings('SUGGESTIONS_ONLY', 1), postingFrequency: 'CUSTOM' } }), (error) => error.code === 'recurring_frequency_weekly_required');
});
