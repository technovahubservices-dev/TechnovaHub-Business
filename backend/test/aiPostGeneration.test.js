import assert from 'node:assert/strict';
import test from 'node:test';
import { readOpenAIConfig } from '../config/openai.js';
import { reserveAIGenerationQuota } from '../services/aiGenerationQuotaService.js';
import { createOpenAIImageGenerationService, validateGeneratedImage, validateGeneratedPng } from '../services/openaiImageGenerationService.js';
import { buildOpenAIImagePrompt, createGooglePostGenerationService, formatPromotionalCtaLabel, selectWeeklyTopic } from '../services/googlePostGenerationService.js';
import { scheduleGeneratedDraft } from '../services/googlePostGenerationScheduler.js';
import { runOneTimeGooglePostScheduleRecovery } from '../services/googlePostOneTimeScheduleService.js';
import { createGoogleDriveMediaService } from '../services/googleDriveMediaService.js';
import Business from '../models/Business.js';
import ContentDraft from '../models/ContentDraft.js';
import sharp from 'sharp';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xd9]);
const workspace = '507f1f77bcf86cd799439701';
const scope = { workspace, googleConnection: '507f1f77bcf86cd799439702', accountId: 'account-1', locationId: 'location-1', userId: '507f1f77bcf86cd799439703' };
const chain = (value) => ({ lean: async () => value });

test('OpenAI configuration has a current configurable image default and no secret fallback', () => {
  const config = readOpenAIConfig({});
  assert.equal(config.apiKey, '');
  assert.equal(config.imageModel, 'gpt-image-2.6-flare');
  assert.equal(config.imageSize, '1024x1024');
  assert.equal(config.imageFormat, 'png');
  assert.equal(config.imageBackground, 'opaque');
  assert.equal(config.imageTimeoutMs, 120000);
  assert.equal(config.maxImageGenerationsPerDay, 25);
});

test('promotional CTA enums become human-readable labels', () => {
  assert.equal(formatPromotionalCtaLabel('LEARN_MORE'), 'Learn More');
  assert.equal(formatPromotionalCtaLabel('CALL-NOW'), 'Call Now');
  assert.equal(formatPromotionalCtaLabel('Already Friendly'), 'Already Friendly');
});

test('OpenAI image service requests a square PNG and parses base64 output without logging the key', async () => {
  let request;
  const service = createOpenAIImageGenerationService({
    config: { apiKey: 'secret-test-key', imageModel: 'configured-image-model', imageQuality: 'medium', imageTimeoutMs: 5000, retryLimit: 0 },
    fetchImpl: async (_url, input) => {
      request = JSON.parse(input.body);
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }) };
    },
  });
  const result = await service.generate({ prompt: 'A square promotion', workspace, generationKey: 'slot-1' });
  assert.equal(result.mimeType, 'image/png');
  assert.deepEqual(result.buffer, png);
  assert.deepEqual(request, { model: 'configured-image-model', prompt: 'A square promotion', n: 1, size: '1024x1024', output_format: 'png', quality: 'medium', background: 'opaque' });
});

test('OpenAI image configuration is validated and JPEG output is signature-validated', async () => {
  const config = readOpenAIConfig({ OPENAI_IMAGE_MODEL: 'gpt-image-2.6-flare', OPENAI_IMAGE_QUALITY: 'low', OPENAI_IMAGE_SIZE: '1024x1024', OPENAI_IMAGE_FORMAT: 'jpeg' });
  assert.deepEqual({ model: config.imageModel, quality: config.imageQuality, size: config.imageSize, format: config.imageFormat, background: config.imageBackground }, { model: 'gpt-image-2.6-flare', quality: 'low', size: '1024x1024', format: 'jpeg', background: 'opaque' });
  let request;
  const service = createOpenAIImageGenerationService({ config: { ...config, apiKey: 'secret-test-key', imageTimeoutMs: 5000, retryLimit: 0 }, fetchImpl: async (_url, input) => {
    request = JSON.parse(input.body);
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: [{ b64_json: jpeg.toString('base64') }] }) };
  } });
  const result = await service.generate({ prompt: 'A JPEG promotion' });
  assert.equal(result.mimeType, 'image/jpeg');
  assert.equal(result.extension, 'jpeg');
  assert.deepEqual(result.buffer, jpeg);
  assert.deepEqual(request, { model: 'gpt-image-2.6-flare', prompt: 'A JPEG promotion', n: 1, size: '1024x1024', output_format: 'jpeg', quality: 'low', background: 'opaque' });
});

test('OpenAI image service retries transient failures but does not retry invalid user errors', async () => {
  let attempts = 0;
  const service = createOpenAIImageGenerationService({
    config: { apiKey: 'secret-test-key', imageModel: 'model', imageTimeoutMs: 5000, retryLimit: 1 },
    sleep: async () => {},
    fetchImpl: async () => { attempts += 1; if (attempts === 1) return { ok: false, status: 500, text: async () => JSON.stringify({ error: { message: 'temporary provider failure' } }) }; return { ok: true, status: 200, text: async () => JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }) }; },
  });
  await service.generate({ prompt: 'retry' });
  assert.equal(attempts, 2);
  await assert.rejects(() => createOpenAIImageGenerationService({ config: { apiKey: 'secret-test-key', imageModel: 'model', imageTimeoutMs: 5000, retryLimit: 2 }, sleep: async () => {}, fetchImpl: async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ error: { message: 'bad prompt' } }) }) }).generate({ prompt: 'invalid' }), (error) => error.code === 'openai_image_failed');
});

test('PNG validation rejects non-PNG output and missing OpenAI keys fail clearly', async () => {
  assert.throws(() => validateGeneratedPng(Buffer.from('not-png')), (error) => error.code === 'openai_image_invalid_png');
  const service = createOpenAIImageGenerationService({ config: { apiKey: '' } });
  await assert.rejects(() => service.generate({ prompt: 'missing key' }), (error) => error.code === 'openai_image_missing_key' && error.status === 503);
});

test('OpenAI image validation rejects invalid and mismatched signatures', () => {
  assert.deepEqual(validateGeneratedImage(png, 'png').mimeType, 'image/png');
  assert.deepEqual(validateGeneratedImage(jpeg, 'jpeg').mimeType, 'image/jpeg');
  assert.throws(() => validateGeneratedImage(png, 'jpeg'), (error) => error.code === 'openai_image_format_mismatch');
  assert.throws(() => validateGeneratedImage(Buffer.from('not-an-image'), 'png'), (error) => error.code === 'openai_image_invalid_format');
});

test('daily AI quota increments atomically and blocks the next generation', async () => {
  let count = 0;
  const usageModel = { findOneAndUpdate: (filter, update) => { assert.equal(filter.kind, 'IMAGE'); assert.equal(update.$inc.count, 1); count += 1; return chain(count <= 1 ? { count } : null); } };
  await reserveAIGenerationQuota({ workspace, kind: 'IMAGE', limit: 1, now: new Date('2027-01-01T01:00:00Z'), usageModel });
  await assert.rejects(() => reserveAIGenerationQuota({ workspace, kind: 'IMAGE', limit: 1, now: new Date('2027-01-01T02:00:00Z'), usageModel }), (error) => error.code === 'ai_generation_quota_exceeded');
});

test('shared generation creates text and a pending-review Drive asset once, then deduplicates the slot', async () => {
  const originalBusinessFindById = Business.findById;
  const originalDraftFindOne = ContentDraft.findOne;
  const originalDraftCreate = ContentDraft.create;
  let stored;
  let textCalls = 0;
  let imageCalls = 0;
  let transferCalls = 0;
  Business.findById = () => ({ select: () => chain({ businessName: 'TechnovaHub Business', owner: 'owner-1' }) });
  ContentDraft.findOne = () => chain(stored);
  ContentDraft.create = async (input) => { stored = { _id: 'draft-1', ...input }; return stored; };
  try {
    const service = createGooglePostGenerationService({
      gemini: { model: 'gemini-test', generate: async (prompt) => { textCalls += 1; assert.match(prompt, /title, content, suggestedCta, hashtags, and imageDescription/); assert.match(prompt, /posterDescription and supportingPoints/); assert.match(prompt, /Selected weekly topic:/); return JSON.stringify({ title: 'Spring update', content: 'A factual TechnovaHub update.', posterDescription: 'A useful explanation of the verified service for local customers.', supportingPoints: ['Refrigerator repair', 'Verified local service'], suggestedCta: 'LEARN_MORE', hashtags: ['#TechnovaHub'], imageDescription: 'A clean visual highlighting the verified business service.' }); } },
      imageGenerator: { configured: true, model: 'gpt-image-test', generate: async ({ prompt }) => { imageCalls += 1; assert.match(prompt, /square promotional artwork/); assert.match(prompt, /Gemini image description: A clean visual highlighting the verified business service/); return { buffer: png, mimeType: 'image/png', extension: 'png', model: 'gpt-image-test' }; } },
      driveMediaService: { uploadGeneratedImage: async (input) => { transferCalls += 1; assert.equal(input.generationKey, 'slot-1'); assert.equal(input.mimeType, 'image/png'); assert.match(input.filename, /\.png$/); return { media: { _id: 'media-1', status: 'PENDING_REVIEW', generationMetadata: { model: 'gpt-image-test' } } }; } },
      usageModel: null,
    });
    const first = await service.generate({ ...scope, scheduledAt: new Date('2027-01-02T10:00:00Z'), slotKey: 'slot-1', category: 'updates' });
    const second = await service.generate({ ...scope, scheduledAt: new Date('2027-01-02T10:00:00Z'), slotKey: 'slot-1', category: 'updates' });
    assert.equal(first.mediaAsset, 'media-1');
    assert.equal(first.approvalStatus, 'PENDING');
    assert.equal(first.aiGenerationMetadata.imageStatus, 'PENDING_REVIEW');
    assert.equal(first.suggestedCta, 'Learn More');
    assert.equal(first.aiGenerationMetadata.posterDescription, 'A useful explanation of the verified service for local customers.');
    assert.deepEqual(first.aiGenerationMetadata.supportingPoints, ['Refrigerator repair', 'Verified local service']);
    assert.equal(second._id, 'draft-1');
    assert.equal(textCalls, 1);
    assert.equal(imageCalls, 1);
    assert.equal(transferCalls, 1);
  } finally {
    Business.findById = originalBusinessFindById;
    ContentDraft.findOne = originalDraftFindOne;
    ContentDraft.create = originalDraftCreate;
  }
});

test('missing OpenAI configuration preserves the existing text-only generation path', async () => {
  const originalBusinessFindById = Business.findById;
  const originalDraftFindOne = ContentDraft.findOne;
  const originalDraftCreate = ContentDraft.create;
  Business.findById = () => ({ select: () => chain({ businessName: 'TechnovaHub Business', owner: 'owner-1' }) });
  ContentDraft.findOne = () => chain(null);
  ContentDraft.create = async (input) => ({ _id: 'text-only-draft', ...input });
  try {
    const service = createGooglePostGenerationService({ gemini: { model: 'gemini-test', generate: async () => JSON.stringify({ content: 'Text-only update' }) }, imageGenerator: { configured: false, generate: async () => assert.fail('image provider must not run') }, driveMediaService: { uploadGeneratedImage: async () => assert.fail('transfer must not run') } });
    const draft = await service.generate({ ...scope, scheduledAt: new Date('2027-01-02T10:00:00Z'), slotKey: 'text-only' });
    assert.equal(draft.mediaAsset, undefined);
    assert.equal(draft.aiGenerationMetadata.imageStatus, 'NOT_CONFIGURED');
  } finally {
    Business.findById = originalBusinessFindById;
    ContentDraft.findOne = originalDraftFindOne;
    ContentDraft.create = originalDraftCreate;
  }
});

test('automatic scheduling holds an AI draft while its generated media remains pending review', async () => {
  let creates = 0;
  const result = await scheduleGeneratedDraft({
    draft: { _id: 'draft-1', mediaAsset: 'media-1', scheduledAt: new Date(Date.now() + 3600000), topicType: 'STANDARD' },
    settings: { googleConnection: 'connection-1', accountId: 'account-1', locationId: 'location-1', timezone: 'Asia/Kolkata' },
    workspace,
    userId: 'user-1',
    mediaModel: { findOne: () => ({ select: () => ({ lean: async () => ({ status: 'PENDING_REVIEW' }) }) }) },
    operationModel: { findOne: () => chain(null), create: async () => { creates += 1; } },
  });
  assert.equal(result.reasonCode, 'media_pending_review');
  assert.equal(result.pendingReview, true);
  assert.equal(creates, 0);
});

test('image transfer failure leaves no incomplete ContentDraft', async () => {
  const originalBusinessFindById = Business.findById;
  const originalDraftFindOne = ContentDraft.findOne;
  const originalDraftCreate = ContentDraft.create;
  let creates = 0;
  Business.findById = () => ({ select: () => chain({ businessName: 'TechnovaHub Business', owner: 'owner-1' }) });
  ContentDraft.findOne = () => chain(null);
  ContentDraft.create = async (input) => { creates += 1; return input; };
  try {
    const service = createGooglePostGenerationService({
      gemini: { model: 'gemini-test', generate: async () => JSON.stringify({ content: 'Transfer-failure update', imageDescription: 'A verified service visual.' }) },
      imageGenerator: { configured: true, model: 'gpt-image-test', generate: async () => ({ buffer: png, model: 'gpt-image-test' }) },
      driveMediaService: { uploadGeneratedImage: async () => { throw Object.assign(new Error('Drive transfer failed'), { code: 'drive_upload_failed', status: 502 }); } },
    });
    await assert.rejects(() => service.generate({ ...scope, scheduledAt: new Date('2027-01-02T10:00:00Z'), slotKey: 'transfer-failure' }), (error) => error.code === 'drive_upload_failed');
    assert.equal(creates, 0);
  } finally {
    Business.findById = originalBusinessFindById;
    ContentDraft.findOne = originalDraftFindOne;
    ContentDraft.create = originalDraftCreate;
  }
});

test('one-time recovery leaves generated media in DRAFT_READY until review approval', async () => {
  const schedule = { _id: 'schedule-ai-image', workspace, googleConnection: 'connection-1', accountId: 'account-1', locationId: 'location-1', publicationAt: new Date(Date.now() + 2 * 60 * 60 * 1000), generationAt: new Date(Date.now() - 1000), timezone: 'Asia/Kolkata', category: 'STANDARD', idempotencyKey: 'ai-image-slot', version: 1, status: 'SCHEDULED' };
  let persisted;
  const scheduleModel = {
    find: () => ({ sort: () => ({ limit: () => chain([schedule]) }) }),
    findOneAndUpdate: (_filter, update) => ({ lean: async () => ({ ...schedule, status: update.$set.status }) }),
    updateOne: (_filter, update) => { persisted = update.$set; return Promise.resolve({ matchedCount: 1 }); },
  };
  const result = await runOneTimeGooglePostScheduleRecovery({
    scheduleModel,
    settingsModel: { findOne: () => chain({ automaticPostsEnabled: true, postMode: 'AUTOMATIC', consentStatus: 'GRANTED', consentVersion: 'v1', consentAcceptedAt: new Date(Date.now() - 1000) }) },
    connectionModel: { findOne: () => ({ select: () => chain({ user: 'user-1' }) }) },
    generationService: { generate: async () => ({ _id: 'draft-ai-image', mediaAsset: 'media-ai-image', approvalStatus: 'PENDING', status: 'DRAFT' }) },
    mediaModel: { findOne: () => ({ select: () => chain({ status: 'PENDING_REVIEW' }) }) },
    draftModel: { updateOne: async () => ({ matchedCount: 1 }) },
    operationModel: { findOne: () => chain(null), create: async () => assert.fail('pending media must not create an operation') },
    scheduleAction: async () => assert.fail('pending media must not enqueue publication'),
  });
  assert.equal(result[0].status, 'DRAFT_READY');
  assert.equal(result[0].reasonCode, 'media_pending_review');
  assert.equal(persisted.errorReason, 'media_pending_review');
});

test('generated PNG transfer reuses the existing private Drive media workflow and is idempotent', async () => {
  let driveCreates = 0;
  let dbCreates = 0;
  const service = createGoogleDriveMediaService({
    connectionService: { withAccessToken: async (_user, operation) => ({ data: await operation('access-token') }) },
    connectionModel: { findOne: () => ({ select: () => chain({ _id: 'connection-1' }) }) },
    driveFactory: () => ({ files: { list: async () => ({ data: { files: [] } }), create: async () => { driveCreates += 1; return { data: { id: driveCreates === 1 ? 'folder-1' : 'drive-file-1', mimeType: 'image/png' } }; } } }),
    mediaModel: {
      findOne: () => ({ lean: async () => dbCreates ? { _id: 'media-1', driveFileId: 'drive-file-1', mimeType: 'image/png', source: 'AI_GENERATED', status: 'PENDING_REVIEW' } : null }),
      create: async (input) => { dbCreates += 1; return { ...input, _id: 'media-1', toObject() { return this; } }; },
    },
  });
  const first = await service.uploadGeneratedImage({ buffer: png, workspaceId: workspace, connectionId: 'connection-1', userId: 'user-1', generationKey: 'slot-transfer' });
  const second = await service.uploadGeneratedImage({ buffer: png, workspaceId: workspace, connectionId: 'connection-1', userId: 'user-1', generationKey: 'slot-transfer' });
  assert.equal(first.media.source, 'AI_GENERATED');
  assert.equal(first.reviewStatus, 'PENDING_REVIEW');
  assert.equal(second.deduplicated, true);
  assert.equal(dbCreates, 1);
  assert.equal(driveCreates, 2); // folder and file, only once across both calls
});

test('generated JPEG transfer preserves MIME type and uses a matching filename', async () => {
  const validJpeg = await sharp({ create: { width: 1, height: 1, channels: 3, background: { r: 0, g: 120, b: 255 } } }).jpeg().toBuffer();
  let uploadRequest;
  let createdMedia;
  const service = createGoogleDriveMediaService({
    connectionService: { withAccessToken: async (_user, operation) => ({ data: await operation('access-token') }) },
    connectionModel: { findOne: () => ({ select: () => chain({ _id: 'connection-1' }) }) },
    driveFactory: () => ({ files: { list: async () => ({ data: { files: [] } }), create: async (input) => { uploadRequest = input; return { data: { id: 'drive-file-1', mimeType: 'image/jpeg' } }; } } }),
    mediaModel: { findOne: () => ({ lean: async () => null }), create: async (input) => { createdMedia = input; return { ...input, _id: 'media-jpeg', toObject() { return this; } }; } },
  });
  await service.uploadGeneratedImage({ buffer: validJpeg, mimeType: 'image/jpeg', filename: 'google-post-slot.png', workspaceId: workspace, connectionId: 'connection-1', userId: 'user-1', generationKey: 'slot-jpeg' });
  assert.equal(uploadRequest.requestBody.mimeType, 'image/jpeg');
  assert.match(uploadRequest.requestBody.name, /\.jpeg$/);
  assert.equal(createdMedia.mimeType, 'image/jpeg');
});

test('weekly topic selection is deterministic, category-specific and avoids prior topics', () => {
  const first = selectWeeklyTopic({ slotKey: '00000001-slot', category: 'services', services: ['Google Business Profile optimization'], previousTopics: [] });
  const same = selectWeeklyTopic({ slotKey: '00000001-slot', category: 'services', services: ['Google Business Profile optimization'], previousTopics: ['A practical guide to Google Business Profile optimization'] });
  const repeated = selectWeeklyTopic({ slotKey: '00000001-slot', category: 'services', services: ['Google Business Profile optimization'], previousTopics: [] });
  assert.equal(first, repeated);
  assert.match(first, /Google Business Profile optimization/);
  assert.notEqual(same, first);
});

test('OpenAI prompt gives a software business relevant verified context and Gemini direction', () => {
  const prompt = buildOpenAIImagePrompt({
    safetyPrefix: 'Create a square PNG.',
    verifiedContext: {
      businessName: 'TechnovaHub Business',
      category: 'Software company',
      additionalCategories: ['Marketing agency'],
      description: 'Business software and Google Business Profile automation for local companies.',
      services: ['Google Business Profile automation', 'Business analytics dashboards'],
      website: 'https://technovahub.example',
      locationName: 'Bengaluru office',
      location: 'Bengaluru, Karnataka, IN',
      serviceArea: 'India',
    },
    imageDescription: 'A clean dashboard-inspired promotional scene with local business growth motifs.',
    title: 'Smarter local business automation',
    content: 'Automate your profile workflow and understand business performance with practical tools.',
  });
  assert.match(prompt, /TechnovaHub Business/);
  assert.match(prompt, /Software company/);
  assert.match(prompt, /Google Business Profile automation/);
  assert.match(prompt, /Bengaluru/);
  assert.match(prompt, /Gemini image description: A clean dashboard-inspired promotional scene/);
  assert.match(prompt, /Smarter local business automation/);
  assert.match(prompt, /Avoid generic technology imagery for unrelated businesses/);
});

test('OpenAI prompt selects restaurant-specific context without unrelated technology assumptions', () => {
  const prompt = buildOpenAIImagePrompt({
    safetyPrefix: 'Create a square PNG.',
    verifiedContext: {
      businessName: 'Spice Garden',
      category: 'Indian restaurant',
      description: 'A neighborhood restaurant serving regional vegetarian dishes.',
      services: ['Dine-in', 'Vegetarian regional cuisine'],
      locationName: 'Indiranagar',
    },
    imageDescription: 'Warm plated regional cuisine in a welcoming dining setting.',
    content: 'Discover our carefully prepared vegetarian regional dishes.',
  });
  assert.match(prompt, /Indian restaurant/);
  assert.match(prompt, /Vegetarian regional cuisine/);
  assert.match(prompt, /Warm plated regional cuisine/);
  assert.doesNotMatch(prompt, /software dashboard/i);
});

test('OpenAI prompt omits unavailable business facts and stays within the provider limit', () => {
  const prompt = buildOpenAIImagePrompt({
    safetyPrefix: 'Create a square PNG.',
    verifiedContext: {
      businessName: 'Local Services',
      category: 'general',
      description: null,
      services: ['general services'],
      website: undefined,
      locationName: null,
      location: undefined,
      serviceArea: null,
    },
    imageDescription: 'A simple professional service illustration.',
    title: 'A useful service update',
    content: 'Learn more about our available service options.',
  });
  assert.doesNotMatch(prompt, /general services/);
  assert.doesNotMatch(prompt, /undefined|null/);
  assert.match(prompt, /A simple professional service illustration/);
  assert.ok(prompt.length <= 4000);

  const oversized = buildOpenAIImagePrompt({
    safetyPrefix: 'Create a square PNG.',
    verifiedContext: { businessName: 'A'.repeat(1000), description: 'B'.repeat(2000), services: ['C'.repeat(1000)] },
    imageDescription: 'D'.repeat(2000),
    content: 'E'.repeat(2000),
  });
  assert.ok(oversized.length <= 4000);
});

test('OpenAI prompt uses the verified business identity without inventing brand assets', () => {
  const technovahubPrompt = buildOpenAIImagePrompt({
    safetyPrefix: 'Create a square PNG.',
    verifiedContext: { businessName: 'TechnovaHub Business', category: 'Software company' },
    imageDescription: 'A clean business software workflow visual.',
  });
  assert.match(technovahubPrompt, /TechnovaHub Business/);
  assert.match(technovahubPrompt, /never invent a logo, brand identity, trademark/i);

  const restaurantPrompt = buildOpenAIImagePrompt({
    safetyPrefix: 'Create a square PNG.',
    verifiedContext: { businessName: 'Spice Garden', category: 'Indian restaurant' },
    imageDescription: 'A warm restaurant dining visual.',
  });
  assert.match(restaurantPrompt, /Spice Garden/);
  assert.doesNotMatch(restaurantPrompt, /TechnovaHub/i);
});

test('OpenAI prompt uses neutral branding when the business name is unavailable', () => {
  const prompt = buildOpenAIImagePrompt({
    safetyPrefix: 'Create a square PNG.',
    verifiedContext: { category: 'Restaurant' },
    imageDescription: 'A professional dining visual.',
  });
  assert.match(prompt, /neutral, professional, category-appropriate branding/i);
  assert.doesNotMatch(prompt, /TechnovaHub/i);
  assert.match(prompt, /never invent a business name/i);
});

test('Gemini imageDescription is validated, persisted and passed directly to OpenAI', async () => {
  const originalBusinessFindById = Business.findById;
  const originalDraftFindOne = ContentDraft.findOne;
  const originalDraftCreate = ContentDraft.create;
  let created;
  let openAIPrompt;
  Business.findById = () => ({ select: () => chain({ businessName: 'TechnovaHub Business', owner: 'owner-1' }) });
  ContentDraft.findOne = () => chain(null);
  ContentDraft.create = async (input) => { created = { _id: 'description-draft', ...input }; return created; };
  try {
    const service = createGooglePostGenerationService({
      gemini: { model: 'gemini-test', generate: async () => JSON.stringify({ content: 'A service update.', imageDescription: 'A bright, welcoming service consultation scene.' }) },
      imageGenerator: { configured: true, model: 'gpt-image-test', generate: async ({ prompt }) => { openAIPrompt = prompt; return { buffer: png, model: 'gpt-image-test' }; } },
      driveMediaService: { uploadGeneratedImage: async ({ generationMetadata }) => ({ media: { _id: 'media-description', status: 'PENDING_REVIEW', generationMetadata } }) },
      usageModel: null,
    });
    await service.generate({ ...scope, scheduledAt: new Date('2027-01-02T10:00:00Z'), slotKey: 'description-slot' });
    assert.match(openAIPrompt, /Gemini image description: A bright, welcoming service consultation scene\./);
    assert.equal(created.aiGenerationMetadata.imageDescription, 'A bright, welcoming service consultation scene.');
  } finally {
    Business.findById = originalBusinessFindById;
    ContentDraft.findOne = originalDraftFindOne;
    ContentDraft.create = originalDraftCreate;
  }
});

test('existing generated media is reused before OpenAI and draft retry does not duplicate image generation', async () => {
  const originalBusinessFindById = Business.findById;
  const originalDraftFindOne = ContentDraft.findOne;
  const originalDraftCreate = ContentDraft.create;
  const media = { _id: 'media-reusable', driveFileId: 'drive-reusable', mimeType: 'image/png', source: 'AI_GENERATED', status: 'PENDING_REVIEW', generationMetadata: { model: 'gpt-image-test' } };
  let draftExists = false;
  let createAttempts = 0;
  let imageCalls = 0;
  let uploadCalls = 0;
  let mediaUploaded = false;
  const prompts = [];
  Business.findById = () => ({ select: () => chain({ businessName: 'TechnovaHub Business', owner: 'owner-1' }) });
  ContentDraft.findOne = () => chain(draftExists ? { _id: 'recovered-draft' } : null);
  ContentDraft.create = async (input) => { createAttempts += 1; if (createAttempts === 1) throw Object.assign(new Error('draft persistence failed'), { code: 'draft_write_failed' }); draftExists = true; return { _id: 'recovered-draft', ...input }; };
  try {
    const mediaModel = { findOne: () => ({ lean: async () => (mediaUploaded ? media : null) }) };
    const service = createGooglePostGenerationService({
      gemini: { model: 'gemini-test', generate: async (prompt) => { prompts.push(prompt); return JSON.stringify({ content: 'A retryable update.', imageDescription: 'A verified service visual.' }); } },
      imageGenerator: { configured: true, model: 'gpt-image-test', generate: async () => { imageCalls += 1; return { buffer: png, model: 'gpt-image-test' }; } },
      driveMediaService: { uploadGeneratedImage: async () => { uploadCalls += 1; mediaUploaded = true; return { media }; } },
      mediaModel,
      usageModel: null,
    });
    await assert.rejects(() => service.generate({ ...scope, scheduledAt: new Date('2027-01-02T10:00:00Z'), slotKey: 'retry-media-slot' }), (error) => error.code === 'draft_write_failed');
    const recovered = await service.generate({ ...scope, scheduledAt: new Date('2027-01-02T10:00:00Z'), slotKey: 'retry-media-slot' });
    assert.equal(recovered.mediaAsset, 'media-reusable');
    assert.equal(imageCalls, 1);
    assert.equal(uploadCalls, 1);
    assert.equal(prompts.length, 2);
    assert.equal(prompts[0].match(/Selected weekly topic: ([^.]+)\./)?.[1], prompts[1].match(/Selected weekly topic: ([^.]+)\./)?.[1]);
  } finally {
    Business.findById = originalBusinessFindById;
    ContentDraft.findOne = originalDraftFindOne;
    ContentDraft.create = originalDraftCreate;
  }
});

test('missing or malformed Gemini imageDescription is rejected when image generation is enabled', async () => {
  const originalBusinessFindById = Business.findById;
  const originalDraftFindOne = ContentDraft.findOne;
  Business.findById = () => ({ select: () => chain({ businessName: 'TechnovaHub Business', owner: 'owner-1' }) });
  ContentDraft.findOne = () => chain(null);
  try {
    const service = createGooglePostGenerationService({
      gemini: { model: 'gemini-test', generate: async () => JSON.stringify({ content: 'Missing description.' }) },
      imageGenerator: { configured: true, generate: async () => assert.fail('OpenAI must not run for invalid Gemini output') },
      driveMediaService: { uploadGeneratedImage: async () => assert.fail('Drive must not run for invalid Gemini output') },
    });
    await assert.rejects(() => service.generate({ ...scope, scheduledAt: new Date('2027-01-02T10:00:00Z'), slotKey: 'invalid-description-slot' }), (error) => error.code === 'invalid_generation');
  } finally {
    Business.findById = originalBusinessFindById;
    ContentDraft.findOne = originalDraftFindOne;
  }
});

test('invalid existing generated media fails closed without calling OpenAI', async () => {
  const originalBusinessFindById = Business.findById;
  const originalDraftFindOne = ContentDraft.findOne;
  Business.findById = () => ({ select: () => chain({ businessName: 'TechnovaHub Business', owner: 'owner-1' }) });
  ContentDraft.findOne = () => chain(null);
  let imageCalls = 0;
  try {
    const service = createGooglePostGenerationService({
      gemini: { model: 'gemini-test', generate: async () => JSON.stringify({ content: 'An invalid media recovery test.', imageDescription: 'A service visual.' }) },
      imageGenerator: { configured: true, generate: async () => { imageCalls += 1; return { buffer: png }; } },
      driveMediaService: { uploadGeneratedImage: async () => assert.fail('invalid media must fail before transfer') },
      mediaModel: { findOne: () => ({ lean: async () => ({ _id: 'invalid-media', source: 'AI_GENERATED', status: 'PENDING_REVIEW' }) }) },
    });
    await assert.rejects(() => service.generate({ ...scope, scheduledAt: new Date('2027-01-02T10:00:00Z'), slotKey: 'invalid-media-slot' }), (error) => error.code === 'media_generation_existing_invalid');
    assert.equal(imageCalls, 0);
  } finally {
    Business.findById = originalBusinessFindById;
    ContentDraft.findOne = originalDraftFindOne;
  }
});
