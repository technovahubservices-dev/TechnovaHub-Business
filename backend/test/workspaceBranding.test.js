import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { composeBrandedImage } from '../services/brandingImageCompositionService.js';
import { createWorkspaceBrandingService, sanitizeBusinessAddress } from '../services/workspaceBrandingService.js';
import { createGooglePostGenerationService } from '../services/googlePostGenerationService.js';
import Business from '../models/Business.js';
import ContentDraft from '../models/ContentDraft.js';

const workspace = '507f1f77bcf86cd799439701';
const user = '507f1f77bcf86cd799439702';
const connection = '507f1f77bcf86cd799439703';
const chain = (value) => ({ select: () => chain(value), lean: async () => value });

test('branding address is sanitized and bounded without inventing content', () => {
  assert.equal(sanitizeBusinessAddress('  12 Main\nStreet,  Chennai  '), '12 Main Street, Chennai');
  assert.throws(() => sanitizeBusinessAddress({ address: 'not text' }), (error) => error.code === 'branding_address_invalid');
});

test('branding service stores workspace-scoped logo metadata and preserves address updates', async () => {
  let saved;
  const settingsModel = {
    findOne: (filter) => chain(filter.workspace === workspace ? { workspace, logoUrl: null, logoAssetId: null, businessAddress: '' } : null),
    findOneAndUpdate: (filter, update) => { saved = { workspace: filter.workspace, ...update.$set }; return { lean: async () => saved }; },
  };
  const assetService = {
    uploadForWorkspace: async (input) => { assert.equal(input.workspaceId, workspace); assert.equal(input.connectionId, connection); return { _id: 'asset-1', url: 'https://api.example.test/media/logo' }; },
    readBuffer: async () => ({ buffer: Buffer.from('unused'), mimeType: 'image/png' }),
    remove: async () => true,
  };
  const service = createWorkspaceBrandingService({ settingsModel, assetService });
  const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#f00' } }).png().toBuffer();
  const result = await service.save({ workspaceId: workspace, userId: user, connectionId: connection, address: '12 Main Street, Chennai', file: { buffer: png, mimetype: 'image/png' } });
  assert.equal(saved.workspace, workspace);
  assert.equal(result.settings.logoUrl, 'https://api.example.test/media/logo');
  assert.equal(result.settings.businessAddress, '12 Main Street, Chennai');
});

test('final composition includes the original logo and exact address while preserving PNG output', async () => {
  const background = await sharp({ create: { width: 400, height: 400, channels: 4, background: '#336699' } }).png().toBuffer();
  const logo = await sharp({ create: { width: 80, height: 40, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } } }).png().toBuffer();
  const result = await composeBrandedImage({ backgroundBuffer: background, logoBuffer: logo, businessAddress: '12 Main Street, Chennai 600001, India', outputFormat: 'png' });
  const metadata = await sharp(result).metadata();
  assert.equal(metadata.format, 'png');
  assert.equal(metadata.width, 400);
  assert.equal(metadata.height, 400);
  assert.notDeepEqual(result, background);
});

test('missing branding leaves the generated image unchanged and does not block generation', async () => {
  const background = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#123456' } }).png().toBuffer();
  const result = await composeBrandedImage({ backgroundBuffer: background, outputFormat: 'png' });
  assert.deepEqual(result, background);
});

test('weekly generation retrieves tenant branding and uploads the composed image once', async (t) => {
  const originalBusinessFindById = Business.findById;
  const originalDraftFindOne = ContentDraft.findOne;
  const originalDraftCreate = ContentDraft.create;
  t.mock.method(Business, 'findById', () => chain({ businessName: 'Sample Workspace', owner: user }));
  t.mock.method(ContentDraft, 'findOne', () => chain(null));
  t.mock.method(ContentDraft, 'create', async (value) => ({ _id: 'draft-branding', ...value }));
  t.after(() => { Business.findById = originalBusinessFindById; ContentDraft.findOne = originalDraftFindOne; ContentDraft.create = originalDraftCreate; });
  const background = await sharp({ create: { width: 64, height: 64, channels: 4, background: '#123456' } }).png().toBuffer();
  const logo = await sharp({ create: { width: 8, height: 8, channels: 4, background: '#ffffff' } }).png().toBuffer();
  let upload;
  const weeklyModel = {
    findOneAndUpdate: (_filter, update) => ({ lean: async () => ({ _id: 'weekly-branding', textState: update.$setOnInsert?.textState || 'COMPLETED', imageState: update.$setOnInsert?.imageState || 'NOT_STARTED', ...update.$set }) }),
    findById: () => ({ lean: async () => ({ _id: 'weekly-branding', textState: 'COMPLETED', imageState: 'NOT_STARTED' }) }),
  };
  const service = createGooglePostGenerationService({
    weeklyModel,
    gemini: { model: 'gemini-test', generate: async () => JSON.stringify({ title: 'Useful update', content: 'A useful workspace update.', imageDescription: 'A clean local business visual.' }) },
    imageGenerator: { configured: true, model: 'image-test', generate: async ({ prompt }) => { assert.match(prompt, /12 Main Street, Chennai/); return { buffer: background, mimeType: 'image/png', extension: 'png' }; } },
    brandingLoader: async ({ workspace: value }) => { assert.equal(value, workspace); return { businessAddress: '12 Main Street, Chennai', logoBuffer: logo, logoMimeType: 'image/png' }; },
    driveMediaService: { uploadGeneratedImage: async (value) => { upload = value; return { media: { _id: 'media-branding', status: 'PENDING_REVIEW' } }; } },
  });
  const result = await service.generate({ workspace, googleConnection: connection, accountId: 'account', locationId: 'location', userId: user, scheduledAt: new Date('2027-01-04T10:00:00Z'), timezone: 'UTC', slotKey: 'branding-slot', automaticWeekly: true, weeklyWeekKey: '2027-W01' });
  assert.equal(result._id, 'draft-branding');
  assert.equal(upload.generationMetadata.branded, true);
  assert.equal(upload.generationMetadata.businessAddressIncluded, true);
  assert.notDeepEqual(upload.buffer, background);
});

test('ONE_TIME_TEST generation retrieves tenant branding and uploads the composed image without weekly claims', async (t) => {
  const originalBusinessFindById = Business.findById;
  const originalDraftFindOne = ContentDraft.findOne;
  const originalDraftCreate = ContentDraft.create;
  t.mock.method(Business, 'findById', () => chain({ businessName: 'Sample Workspace', owner: user }));
  t.mock.method(ContentDraft, 'findOne', () => chain(null));
  t.mock.method(ContentDraft, 'create', async (value) => ({ _id: 'draft-test-branding', ...value }));
  t.after(() => { Business.findById = originalBusinessFindById; ContentDraft.findOne = originalDraftFindOne; ContentDraft.create = originalDraftCreate; });
  const background = await sharp({ create: { width: 64, height: 64, channels: 4, background: '#123456' } }).png().toBuffer();
  const logo = await sharp({ create: { width: 8, height: 8, channels: 4, background: '#ffffff' } }).png().toBuffer();
  let upload;
  let brandingLoads = 0;
  const service = createGooglePostGenerationService({
    weeklyModel: { findOneAndUpdate: () => { throw new Error('weekly claims must not run'); } },
    gemini: { model: 'gemini-test', generate: async () => JSON.stringify({ title: 'Test update', content: 'A useful test update.', imageDescription: 'A clean local business visual.' }) },
    imageGenerator: { configured: true, model: 'image-test', generate: async ({ prompt }) => { assert.match(prompt, /12 Main Street, Chennai/); return { buffer: background, mimeType: 'image/png', extension: 'png' }; } },
    brandingLoader: async ({ workspace: value }) => { brandingLoads += 1; assert.equal(value, workspace); return { businessAddress: '12 Main Street, Chennai', logoBuffer: logo, logoMimeType: 'image/png' }; },
    driveMediaService: { uploadGeneratedImage: async (value) => { upload = value; return { media: { _id: 'media-test-branding', status: 'PENDING_REVIEW' } }; } },
  });
  const result = await service.generate({ workspace, googleConnection: connection, accountId: 'account', locationId: 'location', userId: user, scheduledAt: new Date(0), timezone: 'UTC', slotKey: 'one-time-branding-slot', brandingMode: 'ONE_TIME_TEST' });
  assert.equal(result._id, 'draft-test-branding');
  assert.equal(result.mediaAsset, 'media-test-branding');
  assert.equal(result.status, 'DRAFT');
  assert.equal(result.approvalStatus, 'PENDING');
  assert.equal(brandingLoads, 1);
  assert.equal(upload.generationMetadata.branded, true);
  assert.equal(upload.generationMetadata.businessAddressIncluded, true);
  assert.notDeepEqual(upload.buffer, background);
});
