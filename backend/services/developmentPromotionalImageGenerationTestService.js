import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import os from 'node:os';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import {
  DEVELOPMENT_PROMOTIONAL_IMAGE_TEST_ENV,
  PRODUCTION_PROMOTIONAL_IMAGE_TEST_ENV,
  isPromotionalImageTestEnabled,
} from '../config/development.js';
import { generationSlotKey } from './googlePostGenerationService.js';

export const DEVELOPMENT_PROMOTIONAL_IMAGE_TEST_KEY = 'DEVELOPMENT_PROMOTIONAL_IMAGE_TEST_V1';
export const DEVELOPMENT_PROMOTIONAL_IMAGE_TEST_EMAIL = 'development-promotional-image-test-owner@technovahub.local';

export const DEVELOPMENT_ENVIRONMENT = Object.freeze({
  redisNamespace: 'TECHNOVAHUB_DEV_TEST_REDIS_NAMESPACE',
  outputDirectory: 'TECHNOVAHUB_DEV_IMAGE_OUTPUT_DIR',
});

const fixtureBusinessName = `TechnovaHub ${DEVELOPMENT_PROMOTIONAL_IMAGE_TEST_KEY} Workspace`;
const fixtureAccountId = 'development-account-promotional-image-test';
const fixtureLocationId = 'development-location-promotional-image-test';
const fixtureFolderId = 'development-local-media-folder';
const fixtureBatchId = `development:${DEVELOPMENT_PROMOTIONAL_IMAGE_TEST_KEY}`;

const chainValue = async (query) => {
  const value = typeof query?.lean === 'function' ? query.lean() : query;
  return value?.then ? value : await value;
};

function requiredEnvironmentValue(env, name) {
  const value = String(env?.[name] || '').trim();
  if (!value) throw Object.assign(new Error(`${name} is required for the development promotional image test.`), { code: 'development_test_environment_incomplete' });
  return value;
}

export function assertDevelopmentPromotionalImageTestEnvironment(env = process.env) {
  if (!isPromotionalImageTestEnabled(env)) {
    throw Object.assign(new Error(`Creative testing requires an explicit ${DEVELOPMENT_PROMOTIONAL_IMAGE_TEST_ENV}=true development flag or ${PRODUCTION_PROMOTIONAL_IMAGE_TEST_ENV}=true production flag.`), { code: 'creative_testing_disabled', status: 404 });
  }
  const namespace = env.NODE_ENV === 'development'
    ? requiredEnvironmentValue(env, DEVELOPMENT_ENVIRONMENT.redisNamespace)
    : undefined;
  requiredEnvironmentValue(env, 'GEMINI_API_KEY');
  requiredEnvironmentValue(env, 'OPENAI_API_KEY');
  return { namespace };
}

export function developmentPromotionalImageTestSlotKey(scope) {
  return generationSlotKey({ ...scope, scheduledAt: new Date(0), topicType: DEVELOPMENT_PROMOTIONAL_IMAGE_TEST_KEY });
}

export async function createSyntheticDevelopmentLogo() {
  return sharp({ create: { width: 320, height: 120, channels: 4, background: { r: 24, g: 74, b: 120, alpha: 1 } } })
    .composite([{ input: Buffer.from('<svg width="320" height="120"><text x="20" y="76" fill="white" font-size="42" font-family="Arial">DEV BRAND</text></svg>') }])
    .png()
    .toBuffer();
}

export async function ensureSyntheticDevelopmentFixture({ models, now = new Date(), logoBuffer } = {}) {
  const { User, Business, GoogleConnection, GoogleLocationLink, GooglePostAutomationSettings, MediaAsset } = models || {};
  if (!User || !Business || !GoogleConnection || !GoogleLocationLink || !GooglePostAutomationSettings || !MediaAsset) throw new Error('Development fixture models are incomplete.');
  const effectiveLogoBuffer = logoBuffer || await createSyntheticDevelopmentLogo();

  let user = await chainValue(User.findOne({ email: DEVELOPMENT_PROMOTIONAL_IMAGE_TEST_EMAIL }));
  if (user && user.role !== 'business_owner') throw new Error('The reserved development test owner email is already used by a non-owner account.');
  if (!user) user = await User.create({ name: DEVELOPMENT_PROMOTIONAL_IMAGE_TEST_KEY, email: DEVELOPMENT_PROMOTIONAL_IMAGE_TEST_EMAIL, password: await bcrypt.hash('Development-only-placeholder-password-123!', 12), role: 'business_owner', isActive: true });

  let business = await chainValue(Business.findOne({ businessName: fixtureBusinessName }));
  if (business && String(business.owner) !== String(user._id)) throw new Error('The reserved development test workspace belongs to a different owner.');
  if (!business) business = await Business.create({ businessName: fixtureBusinessName, owner: user._id, members: [] });

  let connection = await chainValue(GoogleConnection.findOne({ user: user._id, workspace: business._id }));
  if (!connection) connection = await GoogleConnection.create({ user: user._id, workspace: business._id, credentials: { access: 'development-placeholder', refresh: 'development-placeholder', expiresAt: new Date(now.getTime() + 86_400_000), scopes: [] }, connectedAt: now, reconnectRequired: false, disconnectPending: false });

  const linkFilter = { workspace: business._id, googleConnection: connection._id, accountResource: `accounts/${fixtureAccountId}`, locationResource: `accounts/${fixtureAccountId}/locations/${fixtureLocationId}` };
  await GoogleLocationLink.findOneAndUpdate(linkFilter, { $set: { displayName: 'Development test location', address: { addressLines: ['Development test address'] }, linkedBy: user._id, linkedAt: now, status: 'linked' } }, { upsert: true, new: true, setDefaultsOnInsert: true });

  const objectKey = `development/${DEVELOPMENT_PROMOTIONAL_IMAGE_TEST_KEY}/branding-logo.png`;
  let logo = await chainValue(MediaAsset.findOne({ objectKey, workspace: business._id }));
  if (!logo) logo = await MediaAsset.create({ workspace: business._id, googleConnection: connection._id, folderId: fixtureFolderId, publicUrl: null, uploadedBy: user._id, originalFilename: 'development-branding-logo.png', objectKey, mimeType: 'image/png', size: effectiveLogoBuffer.length, width: 320, height: 120, status: 'ready' });

  await GooglePostAutomationSettings.findOneAndUpdate(
    { workspace: business._id },
    { $set: { workspace: business._id, googleConnection: connection._id, accountId: fixtureAccountId, locationId: fixtureLocationId, postingFrequency: 'WEEKLY', postMode: 'SUGGESTIONS_ONLY', automaticPostsEnabled: false, publishToGoogle: true, publishToInstagram: false, businessAddress: 'Development test address', logoAssetId: logo._id, enabledContentCategories: ['general'], generationLeadTimeMinutes: 15, timezone: 'UTC' }, $setOnInsert: { updatedBy: user._id } },
    { upsert: true, new: true, setDefaultsOnInsert: true, runValidators: true },
  );

  return { user, business, connection, logo, accountId: fixtureAccountId, locationId: fixtureLocationId, logoBuffer: effectiveLogoBuffer };
}

export function createDevelopmentMediaAdapter({ mediaModel, outputDirectory, now = () => new Date() } = {}) {
  if (!mediaModel?.findOne || !mediaModel?.create) throw new Error('A GoogleDriveMedia model is required.');
  return {
    uploadGeneratedImage: async ({ buffer, mimeType, filename, generationKey, generationMetadata, workspaceId, connectionId }) => {
      const existing = await chainValue(mediaModel.findOne({ workspace: workspaceId, generationKey }));
      if (existing) return { media: existing, deduplicated: true };
      const safeName = path.basename(filename || `${generationKey}.png`);
      await mkdir(outputDirectory, { recursive: true });
      const localPath = path.join(outputDirectory, safeName);
      await writeFile(localPath, buffer);
      const value = { workspace: workspaceId, googleConnection: connectionId, folderId: fixtureFolderId, driveFileId: `development-local:${generationKey}`, filename: safeName, localPath, mimeType, batchId: fixtureBatchId, source: 'AI_GENERATED', generationKey, generationMetadata, status: 'PENDING_REVIEW', uploadedAt: now() };
      try {
        return { media: await mediaModel.create(value) };
      } catch (error) {
        if (error?.code !== 11000) throw error;
        const duplicate = await chainValue(mediaModel.findOne({ workspace: workspaceId, generationKey }));
        if (!duplicate) throw error;
        return { media: duplicate, deduplicated: true };
      }
    },
  };
}

export async function runDevelopmentPromotionalImageGenerationTest({ generationService, fixture, draftModel, mediaModel, publicationOperationModel, slotKey = developmentPromotionalImageTestSlotKey({ workspace: fixture?.business?._id, googleConnection: fixture?.connection?._id, accountId: fixture?.accountId, locationId: fixture?.locationId }), userId = fixture?.user?._id } = {}) {
  if (!generationService?.generate || !fixture?.business || !fixture?.connection || !fixture?.user || !draftModel?.findOne) throw new Error('Development promotional image test dependencies are incomplete.');
  const scope = { workspace: fixture.business._id, googleConnection: fixture.connection._id, accountId: fixture.accountId, locationId: fixture.locationId };
  const existing = await chainValue(draftModel.findOne({ ...scope, generationSlotKey: slotKey }));
  if (existing) {
    if (String(existing.status) !== 'DRAFT' || String(existing.approvalStatus) !== 'PENDING' || !existing.mediaAsset) throw new Error('The development test slot contains an unexpected draft state.');
    return { status: 'DEDUPLICATED', deduplicated: true, draft: existing, slotKey };
  }
  const draft = await generationService.generate({ ...scope, type: 'STANDARD', category: fixture.category || 'general', timezone: fixture.timezone || 'UTC', userId, slotKey, brandingMode: 'ONE_TIME_TEST', generateImage: true });
  if (String(draft?.status) !== 'DRAFT' || String(draft?.approvalStatus) !== 'PENDING' || !draft?.mediaAsset) throw new Error('The development generation did not produce a pending draft with media.');
  if (mediaModel?.findOne) {
    const media = await chainValue(mediaModel.findOne({ _id: draft.mediaAsset, workspace: fixture.business._id, generationKey: slotKey }));
    if (!media) throw new Error('The development draft is not linked to its generated media.');
  }
  if (publicationOperationModel?.findOne && await chainValue(publicationOperationModel.findOne({ workspace: fixture.business._id, draft: draft._id }))) throw new Error('The development image test created a publication operation.');
  return { status: 'GENERATED', deduplicated: false, draft, slotKey };
}

export function stableFixtureDigest() {
  return crypto.createHash('sha256').update(DEVELOPMENT_PROMOTIONAL_IMAGE_TEST_KEY).digest('hex');
}

export { fixtureBusinessName };

export function creativeTestingOutputDirectory(env = process.env) {
  return env.NODE_ENV === 'production'
    ? path.join(os.tmpdir(), 'technovahub-creative-testing')
    : path.resolve(env[DEVELOPMENT_ENVIRONMENT.outputDirectory] || path.resolve(process.cwd(), 'development-promotional-image-test-output'));
}
