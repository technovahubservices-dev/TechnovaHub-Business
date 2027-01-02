import assert from 'node:assert/strict';
import test from 'node:test';
import Business from '../models/Business.js';
import ContentDraft from '../models/ContentDraft.js';
import { createGooglePostGenerationService } from '../services/googlePostGenerationService.js';

const workspace = '507f1f77bcf86cd799439721';
const scope = { workspace, googleConnection: '507f1f77bcf86cd799439722', accountId: 'account-1', locationId: 'location-1', userId: '507f1f77bcf86cd799439723' };
const chain = (value) => ({ select() { return this; }, lean: async () => value });

function providerClaimModel() {
  let row;
  return {
    findOneAndUpdate: (_filter, update) => ({
      lean: async () => {
        row ??= { _id: 'weekly-complete-poster', workspace, weekKey: '2027-W01', generationSlotKey: update.$setOnInsert?.generationSlotKey, textState: 'NOT_STARTED', imageState: 'NOT_STARTED', textAttempts: 0, imageAttempts: 0 };
        if (update.$set?.textState === 'IN_PROGRESS' && row.textState === 'NOT_STARTED') { row.textState = 'IN_PROGRESS'; row.textAttempts += 1; }
        if (update.$set?.imageState === 'IN_PROGRESS' && row.imageState === 'NOT_STARTED') { row.imageState = 'IN_PROGRESS'; row.imageAttempts += 1; }
        if (update.$set?.textState === 'COMPLETED') { row.textState = 'COMPLETED'; row.geminiResponse = update.$set.geminiResponse; }
        if (update.$set?.imageState === 'COMPLETED') { row.imageState = 'COMPLETED'; row.media = update.$set.media; }
        if (update.$set?.textState === 'UNCERTAIN' || update.$set?.imageState === 'UNCERTAIN') Object.assign(row, update.$set);
        return { ...row };
      },
    }),
    findById: () => ({ lean: async () => (row ? { ...row } : null) }),
  };
}

function installWorkspaceMocks(t) {
  const originalBusinessFindById = Business.findById;
  const originalDraftFindOne = ContentDraft.findOne;
  const originalDraftCreate = ContentDraft.create;
  t.mock.method(Business, 'findById', () => chain({ businessName: 'Verified Business', owner: scope.userId }));
  t.mock.method(ContentDraft, 'findOne', () => chain(null));
  t.mock.method(ContentDraft, 'create', async (value) => ({ _id: 'weekly-complete-poster-draft', ...value }));
  t.after(() => {
    Business.findById = originalBusinessFindById;
    ContentDraft.findOne = originalDraftFindOne;
    ContentDraft.create = originalDraftCreate;
  });
}

function createWeeklyCompletePosterService({ branding, gemini, imageGenerator, driveMediaService } = {}) {
  return createGooglePostGenerationService({
    weeklyModel: providerClaimModel(),
    manualWeeklyModel: providerClaimModel(),
    brandingLoader: async () => branding,
    gemini: gemini || { generate: async () => JSON.stringify({ title: 'Verified headline', content: 'Approved factual promotional content for the verified service.', posterDescription: 'Approved description.', supportingPoints: ['Verified service point'], suggestedCta: 'LEARN_MORE', imageDescription: 'Relevant professional artwork.' }) },
    imageGenerator: imageGenerator || { configured: true, model: 'image-test', generate: async () => ({ buffer: Buffer.from('complete-poster'), mimeType: 'image/png', extension: 'png' }) },
    driveMediaService: driveMediaService || { uploadGeneratedImage: async () => ({ media: { _id: 'weekly-media', status: 'PENDING_REVIEW' } }) },
    usageModel: null,
  });
}

const baseBranding = { businessName: 'Verified Brand', businessAddress: '12 Knowledge Park, Puducherry 605001, India', phoneNumber: '+91 98765 43210', emailAddress: 'hello@example.com', websiteUrl: 'https://example.com', tagline: 'Practical technology for local teams', primaryBrandColor: '#123456', secondaryBrandColor: '#F5C542', socialLinks: { instagram: 'https://instagram.com/example' }, logoBuffer: Buffer.from('original-logo-bytes'), logoMimeType: 'image/png' };

test('weekly complete-poster mode rejects missing logo or address before Gemini', async (t) => {
  installWorkspaceMocks(t);
  let geminiCalls = 0;
  const service = createWeeklyCompletePosterService({ branding: { businessName: 'Verified Brand', businessAddress: '', logoBuffer: null }, gemini: { generate: async () => { geminiCalls += 1; return '{}'; } } });
  await assert.rejects(() => service.generate({ ...scope, slotKey: 'weekly-missing-branding', scheduledAt: new Date('2027-01-04T10:00:00Z'), automaticWeekly: true, weeklyWeekKey: '2027-W01', brandingMode: 'WEEKLY_COMPLETE_POSTER', testingQuotaBypass: true }), (error) => error.code === 'weekly_complete_poster_branding_unavailable');
  assert.equal(geminiCalls, 0);
});

test('weekly complete-poster mode rejects oversized mandatory branding before Gemini', async (t) => {
  installWorkspaceMocks(t);
  let geminiCalls = 0;
  const service = createWeeklyCompletePosterService({ branding: { ...baseBranding, businessAddress: 'A'.repeat(500), websiteUrl: `https://${'x'.repeat(2000)}.com` }, gemini: { generate: async () => { geminiCalls += 1; return '{}'; } } });
  await assert.rejects(() => service.generate({ ...scope, slotKey: 'weekly-overflow', scheduledAt: new Date('2027-01-04T10:00:00Z'), automaticWeekly: true, weeklyWeekKey: '2027-W01', brandingMode: 'WEEKLY_COMPLETE_POSTER', testingQuotaBypass: true }), (error) => error.code === 'complete_poster_prompt_overflow');
  assert.equal(geminiCalls, 0);
});

test('weekly complete-poster mode makes one Gemini call and one Image Edit call with the original logo', async (t) => {
  installWorkspaceMocks(t);
  let geminiCalls = 0;
  let imageCalls = 0;
  let upload;
  const service = createWeeklyCompletePosterService({
    branding: baseBranding,
    gemini: { generate: async (prompt) => { geminiCalls += 1; assert.match(prompt, /descriptionIntro, descriptionPoints/); assert.match(prompt, /3 to 5 distinct useful factual objects/); return JSON.stringify({ title: 'Verified headline', content: 'Approved factual promotional content for the verified service.', posterDescription: 'Approved description.', supportingPoints: ['Verified service point'], suggestedCta: 'LEARN_MORE', imageDescription: 'Relevant professional artwork.' }); } },
    imageGenerator: { configured: true, model: 'image-test', generate: async (input) => { imageCalls += 1; assert.equal(input.completePoster, true); assert.equal(input.retryLimit, 0); assert.deepEqual(input.referenceImage.buffer, baseBranding.logoBuffer); for (const value of ['Verified Brand', baseBranding.businessAddress, baseBranding.phoneNumber, baseBranding.emailAddress, baseBranding.websiteUrl, baseBranding.tagline, baseBranding.primaryBrandColor, baseBranding.socialLinks.instagram]) assert.match(input.prompt, new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))); return { buffer: Buffer.from('complete-poster'), mimeType: 'image/png', extension: 'png' }; } },
    driveMediaService: { uploadGeneratedImage: async (input) => { upload = input; return { media: { _id: 'weekly-media', status: 'PENDING_REVIEW' } }; } },
  });
  const draft = await service.generate({ ...scope, slotKey: 'weekly-complete-poster', scheduledAt: new Date('2027-01-04T10:00:00Z'), automaticWeekly: true, weeklyWeekKey: '2027-W01', brandingMode: 'WEEKLY_COMPLETE_POSTER', testingQuotaBypass: true });
  assert.equal(geminiCalls, 1);
  assert.equal(imageCalls, 1);
  assert.equal(upload.generationMetadata.posterGenerationMode, 'COMPLETE_POSTER_IMAGE_EDIT');
  assert.equal(draft.status, 'DRAFT');
  assert.equal(draft.approvalStatus, 'PENDING');
});

test('weekly Image Edit failure is surfaced without a Sharp fallback or media upload', async (t) => {
  installWorkspaceMocks(t);
  let uploadCalls = 0;
  const service = createWeeklyCompletePosterService({
    branding: baseBranding,
    imageGenerator: { configured: true, generate: async () => { throw Object.assign(new Error('Image Edit unavailable'), { code: 'openai_image_unavailable' }); } },
    driveMediaService: { uploadGeneratedImage: async () => { uploadCalls += 1; throw new Error('must not upload'); } },
  });
  await assert.rejects(() => service.generate({ ...scope, slotKey: 'weekly-image-failure', scheduledAt: new Date('2027-01-04T10:00:00Z'), automaticWeekly: true, weeklyWeekKey: '2027-W01', brandingMode: 'WEEKLY_COMPLETE_POSTER', testingQuotaBypass: true }), (error) => error.code === 'openai_image_unavailable');
  assert.equal(uploadCalls, 0);
});

test('same weekly slot returns the existing draft before another Gemini or Image Edit request', async (t) => {
  installWorkspaceMocks(t);
  let geminiCalls = 0;
  let imageCalls = 0;
  const existing = { _id: 'existing-weekly-draft', workspace, generationSlotKey: 'weekly-idempotent', status: 'DRAFT', approvalStatus: 'PENDING' };
  t.mock.method(ContentDraft, 'findOne', () => chain(existing));
  const service = createWeeklyCompletePosterService({
    branding: baseBranding,
    gemini: { generate: async () => { geminiCalls += 1; return '{}'; } },
    imageGenerator: { configured: true, generate: async () => { imageCalls += 1; return {}; } },
  });
  const draft = await service.generate({ ...scope, slotKey: 'weekly-idempotent', scheduledAt: new Date('2027-01-04T10:00:00Z'), automaticWeekly: true, weeklyWeekKey: '2027-W01', brandingMode: 'WEEKLY_COMPLETE_POSTER', testingQuotaBypass: true });
  assert.equal(draft._id, existing._id);
  assert.equal(geminiCalls, 0);
  assert.equal(imageCalls, 0);
});
