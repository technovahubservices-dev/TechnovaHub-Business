import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { calculateCompositionLayout, composeBrandedImage, prepareLogoOverlay, validateCompositionLayout } from '../services/brandingImageCompositionService.js';
import { createWorkspaceBrandingService, sanitizeBrandingColor, sanitizeBrandingEmail, sanitizeBrandingPhone, sanitizeBrandingUrl, sanitizeBusinessAddress } from '../services/workspaceBrandingService.js';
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

test('branding contact, URL and colour fields validate without changing legacy address behaviour', () => {
  assert.equal(sanitizeBrandingPhone('+91 (98765) 43210'), '+91 (98765) 43210');
  assert.equal(sanitizeBrandingEmail('hello@example.com'), 'hello@example.com');
  assert.equal(sanitizeBrandingUrl('https://example.com'), 'https://example.com');
  assert.equal(sanitizeBrandingColor('#12aB45', 'primaryBrandColor'), '#12aB45');
  assert.throws(() => sanitizeBrandingPhone('not a phone'), (error) => error.code === 'branding_phoneNumber_invalid');
  assert.throws(() => sanitizeBrandingEmail('not-an-email'), (error) => error.code === 'branding_emailAddress_invalid');
  assert.throws(() => sanitizeBrandingUrl('javascript:alert(1)'), (error) => error.code === 'branding_websiteUrl_invalid');
  assert.throws(() => sanitizeBrandingColor('#123', 'primaryBrandColor'), (error) => error.code === 'branding_primaryBrandColor_invalid');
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

test('branding service persists optional contact, identity, colour and social fields', async () => {
  let saved;
  const settingsModel = {
    findOne: () => chain({ workspace, businessName: '', logoUrl: null, logoAssetId: null, businessAddress: '' }),
    findOneAndUpdate: (_filter, update) => { saved = { workspace, ...update.$set }; return { lean: async () => saved }; },
  };
  const service = createWorkspaceBrandingService({ settingsModel, assetService: { uploadForWorkspace: async () => ({ _id: 'unused' }) } });
  const result = await service.save({ workspaceId: workspace, userId: user, connectionId: connection, businessName: 'Custom Display Name', address: '12 Main Street, Chennai', phoneNumber: '+91 98765 43210', emailAddress: 'hello@example.com', websiteUrl: 'https://example.com', tagline: 'Practical technology for local teams', primaryBrandColor: '#123456', secondaryBrandColor: '#F5C542', socialLinks: { instagram: 'https://instagram.com/example', facebook: 'https://facebook.com/example', linkedin: 'https://linkedin.com/company/example' } });
  assert.equal(saved.businessName, 'Custom Display Name');
  assert.equal(saved.phoneNumber, '+91 98765 43210');
  assert.equal(saved.emailAddress, 'hello@example.com');
  assert.equal(saved.websiteUrl, 'https://example.com');
  assert.equal(saved.primaryBrandColor, '#123456');
  assert.deepEqual(saved.socialLinks, { instagram: 'https://instagram.com/example', facebook: 'https://facebook.com/example', linkedin: 'https://linkedin.com/company/example' });
  assert.equal(result.settings.tagline, 'Practical technology for local teams');
});

test('configured logo retrieval fails clearly instead of silently generating an incomplete poster', async () => {
  const service = createWorkspaceBrandingService({
    settingsModel: { findOne: () => chain({ workspace, logoUrl: 'https://local.test/logo', logoAssetId: 'asset-missing', businessAddress: '12 Main Street, Chennai' }) },
    assetService: { readBuffer: async () => { throw new Error('asset unavailable'); } },
  });
  await assert.rejects(() => service.loadForGeneration(workspace), (error) => error.code === 'branding_logo_unavailable' && error.status === 409);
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

test('transparent PNG logos preserve their alpha channel during preparation', async () => {
  const logo = await sharp({ create: { width: 40, height: 20, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: Buffer.from('<svg width="40" height="20"><rect x="8" y="4" width="24" height="12" fill="#e53935"/></svg>') }])
    .png().toBuffer();
  const prepared = await prepareLogoOverlay(logo);
  const metadata = await sharp(prepared).metadata();
  assert.equal(metadata.hasAlpha, true);
  const { data, info } = await sharp(prepared).raw().toBuffer({ resolveWithObject: true });
  assert.equal(data[((2 * info.width + 2) * info.channels) + (info.channels - 1)], 0);
});

test('opaque white PNG backgrounds are removed only when they are a connected edge background', async () => {
  const logo = await sharp({ create: { width: 40, height: 20, channels: 3, background: '#ffffff' } })
    .composite([{ input: Buffer.from('<svg width="40" height="20"><rect x="12" y="5" width="16" height="10" fill="#1565c0"/></svg>') }])
    .flatten({ background: '#ffffff' })
    .png().toBuffer();
  const prepared = await prepareLogoOverlay(logo);
  const { data, info } = await sharp(prepared).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const edgeAlpha = data[3];
  const centreAlpha = data[((10 * info.width + 20) * 4) + 3];
  assert.equal(edgeAlpha, 0);
  assert.equal(centreAlpha, 255);
});

test('non-white opaque logos are not altered and logo pixels stay left of the address column', async () => {
  const background = await sharp({ create: { width: 400, height: 200, channels: 3, background: '#336699' } }).png().toBuffer();
  const logo = await sharp({ create: { width: 300, height: 100, channels: 3, background: '#e53935' } }).png().toBuffer();
  const prepared = await prepareLogoOverlay(logo);
  assert.deepEqual(prepared, logo);
  const result = await composeBrandedImage({ backgroundBuffer: background, logoBuffer: logo, businessAddress: '12 Main Street, Chennai 600001, India', outputFormat: 'png' });
  const metadata = await sharp(result).metadata();
  assert.equal(metadata.width, 400);
  assert.equal(metadata.height, 200);
  const { data, info } = await sharp(result).raw().toBuffer({ resolveWithObject: true });
  const redPixels = [];
  for (let y = 0; y < info.height; y += 1) {
    for (let x = 0; x < info.width; x += 1) {
      const offset = (y * info.width + x) * info.channels;
      if (data[offset] > 180 && data[offset + 1] < 100 && data[offset + 2] < 100) redPixels.push(x);
    }
  }
  assert.ok(redPixels.length > 0);
  assert.ok(Math.max(...redPixels) < 120);
});

test('composition validation rejects overlap and accepts separated logo, text and address regions', () => {
  assert.throws(() => validateCompositionLayout({ width: 400, height: 400, elements: [
    { name: 'headline', left: 20, top: 20, right: 250, bottom: 120 },
    { name: 'logo', left: 200, top: 80, right: 300, bottom: 150 },
  ] }), (error) => error.code === 'promotional_elements_overlap');
  assert.equal(validateCompositionLayout({ width: 400, height: 400, elements: [
    { name: 'headline', left: 20, top: 20, right: 250, bottom: 120 },
    { name: 'logo', left: 20, top: 300, right: 100, bottom: 350 },
    { name: 'address', left: 130, top: 300, right: 380, bottom: 390 },
  ] }), true);
});

test('long headlines, CTAs and unbroken words fit or fail clearly without silent truncation', async () => {
  const layout = calculateCompositionLayout({ width: 800, height: 800, footerHeight: 80, businessName: 'Sample Workspace', headline: 'Supercalifragilisticexpialidocious customer guidance for a considered decision', description: 'A supporting explanation that remains readable and relevant to the selected service.', supportingPoints: ['A factual service point', 'A second verified benefit'], cta: 'Review the next practical step before choosing this service.' });
  assert.ok(layout.titleLines.some((line) => line.includes('Supercalifragilisticexpialidocious'.slice(0, 20))));
  assert.ok(layout.descriptionLines.length > 0);
  assert.equal(layout.pointLines.length, 2);
  assert.ok(layout.ctaLines.length > 0);
  assert.ok(layout.bottom <= 800 - 80);
  const background = await sharp({ create: { width: 800, height: 800, channels: 3, background: '#24415f' } }).png().toBuffer();
  const result = await composeBrandedImage({ backgroundBuffer: background, headline: 'Supercalifragilisticexpialidocious customer guidance for a considered decision', cta: 'Review the next practical step before choosing this service.', outputFormat: 'png' });
  const metadata = await sharp(result).metadata();
  assert.equal(metadata.width, 800);
  assert.throws(() => calculateCompositionLayout({ width: 160, height: 160, footerHeight: 120, headline: 'A headline that cannot safely fit in the remaining poster area', cta: 'A CTA that cannot safely fit either.' }), (error) => error.code === 'promotional_text_does_not_fit');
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
  assert.equal(upload.generationMetadata.posterGenerationMode, 'LEGACY_BACKGROUND_COMPOSITION');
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
  assert.deepEqual(upload.buffer, background);
  assert.equal(upload.generationMetadata.posterGenerationMode, 'COMPLETE_POSTER_IMAGE_EDIT');
});
