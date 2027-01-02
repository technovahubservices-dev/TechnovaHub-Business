import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import Business from '../models/Business.js';
import ContentDraft from '../models/ContentDraft.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import { createGooglePostGenerationService } from '../services/googlePostGenerationService.js';
import { createWorkspaceBrandingService } from '../services/workspaceBrandingService.js';

const workspace = '507f1f77bcf86cd799439711';
const user = '507f1f77bcf86cd799439712';
const connection = '507f1f77bcf86cd799439713';
const chain = (value) => ({ select() { return this; }, sort() { return this; }, limit() { return this; }, lean: async () => value });

function isolatedWeeklyModel() {
  let row;
  return {
    findOneAndUpdate: (_filter, update) => ({
      lean: async () => {
        row ??= { _id: 'isolated-weekly', workspace, weekKey: '2027-W01', generationSlotKey: update.$setOnInsert?.generationSlotKey, textState: 'NOT_STARTED', imageState: 'NOT_STARTED', textAttempts: 0, imageAttempts: 0 };
        if (update.$set?.textState === 'IN_PROGRESS' && row.textState === 'NOT_STARTED') { row.textState = 'IN_PROGRESS'; row.textAttempts += 1; }
        if (update.$set?.imageState === 'IN_PROGRESS' && row.imageState === 'NOT_STARTED') { row.imageState = 'IN_PROGRESS'; row.imageAttempts += 1; }
        if (update.$set?.textState === 'COMPLETED') { row.textState = 'COMPLETED'; row.geminiResponse = update.$set.geminiResponse; }
        if (update.$set?.imageState === 'COMPLETED') { row.imageState = 'COMPLETED'; row.media = update.$set.media; }
        return { ...row };
      },
    }),
    findById: () => ({ lean: async () => (row ? { ...row } : null) }),
    snapshot: () => ({ ...row }),
  };
}

test('weekly complete-poster mode uses one mocked Image Edit poster without publication', async (t) => {
  const originalBusinessFindById = Business.findById;
  const originalDraftFindOne = ContentDraft.findOne;
  const originalDraftCreate = ContentDraft.create;
  const originalLocationFindOne = GoogleLocationLink.findOne;
  const drafts = [];
  const media = { _id: 'isolated-media', status: 'PENDING_REVIEW' };
  let geminiCalls = 0;
  let imageCalls = 0;
  let uploadCalls = 0;
  let publicationCreates = 0;
  t.mock.method(Business, 'findById', () => chain({ businessName: 'TechnovaHub', owner: user }));
  t.mock.method(GoogleLocationLink, 'findOne', () => chain({ _id: 'isolated-location-link', displayName: 'TechnovaHub', address: { addressLines: ['12 Knowledge Park'], locality: 'Puducherry', postalCode: '605001', regionCode: 'IN' } }));
  t.mock.method(ContentDraft, 'findOne', (filter) => chain(drafts.find((draft) => (
    filter.generationSlotKey ? draft.generationSlotKey === filter.generationSlotKey : draft.workspace === filter.workspace && String(draft.scheduledAt) === String(filter.scheduledAt)
  )) || null));
  t.mock.method(ContentDraft, 'create', async (value) => { const draft = { _id: `draft-${drafts.length + 1}`, ...value }; drafts.push(draft); return draft; });
  t.after(() => { Business.findById = originalBusinessFindById; ContentDraft.findOne = originalDraftFindOne; ContentDraft.create = originalDraftCreate; GoogleLocationLink.findOne = originalLocationFindOne; });

  const background = await sharp({ create: { width: 1024, height: 1024, channels: 4, background: '#24415f' } }).png().toBuffer();
  const logo = await sharp({ create: { width: 96, height: 48, channels: 4, background: '#f5c542' } }).png().toBuffer();
  const brandingSettingsModel = { findOne: () => chain({ workspace, logoUrl: 'https://local.test/logo', logoAssetId: 'logo-asset', businessName: 'TechnovaHub', businessAddress: '12 Knowledge Park, Puducherry 605001, India', phoneNumber: '+91 98765 43210', emailAddress: 'hello@example.com', websiteUrl: 'https://example.com', tagline: 'Practical technology for local teams', primaryBrandColor: '#123456', secondaryBrandColor: '#F5C542', socialLinks: { instagram: 'https://instagram.com/example' } }) };
  const brandingAssetService = { readBuffer: async ({ assetId, workspaceId }) => { assert.equal(assetId, 'logo-asset'); assert.equal(workspaceId, workspace); return { buffer: logo, mimeType: 'image/png' }; } };
  const branding = createWorkspaceBrandingService({ settingsModel: brandingSettingsModel, assetService: brandingAssetService });
  const weeklyModel = isolatedWeeklyModel();
  const service = createGooglePostGenerationService({
    weeklyModel,
    brandingLoader: branding.loadForGeneration,
    gemini: { model: 'gemini-mock', generate: async (prompt) => { geminiCalls += 1; assert.match(prompt, /TechnovaHub/); return JSON.stringify({ title: 'Practical technology for growing teams', content: 'A useful, factual technology tip for local businesses.', suggestedCta: 'Learn more', hashtags: ['#Technology'], imageDescription: 'A clean promotional visual showing a business team using practical digital tools.' }); } },
    imageGenerator: { configured: true, model: 'image-mock', generate: async ({ prompt, completePoster, referenceImage, retryLimit }) => { imageCalls += 1; assert.equal(completePoster, true); assert.equal(retryLimit, 0); assert.deepEqual(referenceImage.buffer, logo); for (const value of ['12 Knowledge Park, Puducherry 605001, India', '+91 98765 43210', 'hello@example.com', 'https://example.com', 'Practical technology for local teams', '#123456', 'https://instagram.com/example']) assert.match(prompt, new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))); return { buffer: background, mimeType: 'image/png', extension: 'png', model: 'image-mock' }; } },
    driveMediaService: { uploadGeneratedImage: async ({ buffer, mimeType, filename, workspaceId, generationMetadata }) => { uploadCalls += 1; assert.equal(workspaceId, workspace); assert.equal(mimeType, 'image/png'); assert.match(filename, /\.png$/); assert.deepEqual(buffer, background); assert.equal(generationMetadata.posterGenerationMode, 'COMPLETE_POSTER_IMAGE_EDIT'); const metadata = await sharp(buffer).metadata(); assert.equal(metadata.format, 'png'); assert.equal(metadata.width, 1024); assert.equal(metadata.height, 1024); return { media: media, reviewStatus: 'PENDING_REVIEW' }; } },
    settingsModel: null,
  });

  const settings = { postingFrequency: 'WEEKLY', postMode: 'SUGGESTIONS_ONLY', preferredPostingDays: [1], preferredPostingTimes: ['10:00'], timezone: 'UTC', enabledContentCategories: ['general'] };
  const first = await service.weekly({ workspace, googleConnection: connection, accountId: 'account', locationId: 'location', settings, userId: user, now: new Date('2027-01-04T09:30:00.000Z'), leadTimeMs: 60 * 60 * 1000 });
  const second = await service.weekly({ workspace, googleConnection: connection, accountId: 'account', locationId: 'location', settings, userId: user, now: new Date('2027-01-04T09:30:00.000Z'), leadTimeMs: 60 * 60 * 1000 });

  assert.equal(first.length, 1);
  assert.equal(second.length, 0);
  assert.equal(drafts.length, 1);
  assert.equal(first[0].mediaAsset, media._id);
  assert.equal(first[0].status, 'DRAFT');
  assert.equal(first[0].approvalStatus, 'PENDING');
  assert.equal(geminiCalls, 1);
  assert.equal(imageCalls, 1);
  assert.equal(uploadCalls, 1);
  assert.equal(publicationCreates, 0);
  assert.deepEqual(weeklyModel.snapshot(), { _id: 'isolated-weekly', workspace, weekKey: '2027-W01', generationSlotKey: first[0].generationSlotKey, textState: 'COMPLETED', imageState: 'COMPLETED', textAttempts: 1, imageAttempts: 1, geminiResponse: { title: 'Practical technology for growing teams', content: 'A useful, factual technology tip for local businesses.', suggestedCta: 'Learn more', hashtags: ['#Technology'], imageDescription: 'A clean promotional visual showing a business team using practical digital tools.' }, media: media._id });
});
