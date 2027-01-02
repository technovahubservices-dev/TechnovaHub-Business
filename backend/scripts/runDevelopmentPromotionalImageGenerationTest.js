import dotenv from 'dotenv';
import mongoose from 'mongoose';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readAiConfig } from '../config/ai.js';
import { readOpenAIConfig } from '../config/openai.js';
import { createGeminiService } from '../services/geminiService.js';
import { createOpenAIImageGenerationService } from '../services/openaiImageGenerationService.js';
import { createWorkspaceBrandingService } from '../services/workspaceBrandingService.js';
import { createGooglePostGenerationService } from '../services/googlePostGenerationService.js';
import {
  DEVELOPMENT_ENVIRONMENT,
  assertDevelopmentPromotionalImageTestEnvironment,
  createDevelopmentMediaAdapter,
  createSyntheticDevelopmentLogo,
  creativeTestingOutputDirectory,
  runDevelopmentPromotionalImageGenerationTest,
} from '../services/developmentPromotionalImageGenerationTestService.js';
import Business from '../models/Business.js';
import GoogleConnection from '../models/GoogleConnection.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import GooglePostAutomationSettings from '../models/GooglePostAutomationSettings.js';
import WorkspaceAISettings from '../models/WorkspaceAISettings.js';
import ContentDraft from '../models/ContentDraft.js';

dotenv.config();

const fixture = Object.freeze({
  user: { _id: 'development-promotional-image-test-owner' },
  business: { _id: 'development-promotional-image-test-workspace', businessName: 'Synthetic Development Business', owner: 'development-promotional-image-test-owner', members: [] },
  connection: { _id: 'development-promotional-image-test-google-connection' },
  accountId: 'development-promotional-image-test-account',
  locationId: 'development-promotional-image-test-location',
});

function chain(value) {
  return { select: () => chain(value), sort: () => chain(value), limit: () => chain(value), lean: async () => value };
}

function matches(value, filter) {
  return Object.entries(filter || {}).every(([key, expected]) => {
    if (key === '$or') return expected.some((branch) => matches(value, branch));
    return String(value?.[key]) === String(expected);
  });
}

function createInMemoryModel(initial = []) {
  const records = [...initial];
  return {
    records,
    findOne: (filter) => chain(records.find((value) => matches(value, filter)) || null),
    find: (filter) => chain(records.filter((value) => matches(value, filter))),
    create: async (value) => { const record = { _id: `${value.generationKey || value.generationSlotKey || 'record'}:${records.length + 1}`, ...value }; records.push(record); return record; },
  };
}

function createInMemoryBusinessModel(business) {
  return { findById: () => ({ select: () => chain(business) }) };
}

function createInMemoryUsageModel() {
  const usage = new Map();
  return {
    findOneAndUpdate: (filter, update) => {
      const key = `${filter.workspace}:${filter.day}:${filter.kind}`;
      const current = usage.get(key) || { workspace: filter.workspace, day: filter.day, kind: filter.kind, count: 0 };
      if (current.count >= 1) return chain(null);
      current.count += Number(update.$inc?.count || 0);
      usage.set(key, current);
      return chain(current);
    },
    values: usage,
  };
}

function developmentProviderEnv(env) {
  return {
    ...env,
    AI_MAX_TEXT_GENERATIONS_PER_DAY: '1',
    AI_MAX_IMAGE_GENERATIONS_PER_DAY: '1',
    AI_GENERATION_RETRY_LIMIT: '0',
  };
}

function validGoogleResource(value) {
  return /^\d+$/.test(String(value || '').trim()) ? String(value).trim() : null;
}

export async function resolveProductionCreativeTestFixture({ request, models = {}, stageLogger = null } = {}) {
  const execute = async () => {
  const workspace = String(request?.tenant?.businessId || '').trim();
  const userId = String(request?.user?._id || '').trim();
  if (!mongoose.isObjectIdOrHexString(workspace) || !mongoose.isObjectIdOrHexString(userId)) {
    throw Object.assign(new Error('A valid authenticated workspace and user are required for production Creative Testing.'), { code: 'creative_testing_scope_invalid', status: 400 });
  }

  const businessModel = models.Business || Business;
  const connectionModel = models.GoogleConnection || GoogleConnection;
  const linkModel = models.GoogleLocationLink || GoogleLocationLink;
  const settingsModel = models.GooglePostAutomationSettings || GooglePostAutomationSettings;
  const business = await businessModel.findOne({ _id: workspace, $or: [{ owner: userId }, { members: { $elemMatch: { user: userId, role: { $in: ['administrator', 'manager', 'staff', 'team_member'] } } } }] }).select('businessName owner members').lean();
  if (!business) throw Object.assign(new Error('The authenticated user does not have access to this workspace.'), { code: 'creative_testing_workspace_forbidden', status: 403 });
  const settings = await settingsModel.findOne({ workspace }).select('googleConnection accountId locationId timezone enabledContentCategories').lean();
  const connectionId = String(settings?.googleConnection || '').trim();
  const accountId = validGoogleResource(settings?.accountId);
  const locationId = validGoogleResource(settings?.locationId);
  if (!mongoose.isObjectIdOrHexString(connectionId) || !accountId || !locationId) {
    throw Object.assign(new Error('The workspace has no valid configured Google connection and location.'), { code: 'creative_testing_google_scope_invalid', status: 409 });
  }
  const connection = await connectionModel.findOne({ _id: connectionId, workspace, user: userId }).select('_id').lean();
  if (!connection) throw Object.assign(new Error('The configured Google connection is not owned by this workspace user.'), { code: 'creative_testing_google_connection_forbidden', status: 403 });
  const link = await linkModel.findOne({ workspace, googleConnection: connectionId, accountResource: `accounts/${accountId}`, locationResource: `accounts/${accountId}/locations/${locationId}`, status: 'linked' }).select('_id').lean();
  if (!link) throw Object.assign(new Error('The configured Google location is not linked to this workspace connection.'), { code: 'creative_testing_google_location_unlinked', status: 409 });
  return { user: { _id: userId }, business: { ...business, _id: workspace }, connection: { _id: connectionId }, accountId, locationId, timezone: String(settings?.timezone || 'UTC'), category: settings?.enabledContentCategories?.[0] || 'general' };
  };
  return stageLogger?.run ? stageLogger.run('google_connection_location_resolution', execute) : execute();
}

function safeError(error) {
  return String(error?.message || error || 'Development promotional image test failed')
    .replace(/bearer\s+[^\s]+/ig, 'Bearer [redacted]')
    .slice(0, 500);
}

export async function runDevelopmentPromotionalImageGenerationTestScript({ env = process.env, request, generationDependencies, stageLogger = null } = {}) {
  assertDevelopmentPromotionalImageTestEnvironment(env);
  const production = env.NODE_ENV === 'production';
  const activeFixture = production ? await resolveProductionCreativeTestFixture({ request, stageLogger }) : fixture;
  const providerEnv = developmentProviderEnv(env);
  let settingsModel;
  let brandingLoader;
  let businessContextLoader;
  let keywordContextLoader;
  let gemini;
  let imageGenerator;
  let recentContentLoader;
  if (production) {
    if (!generationDependencies?.gemini || !generationDependencies?.imageGenerator || !generationDependencies?.brandingLoader || !generationDependencies?.businessContextLoader || !generationDependencies?.keywordContextLoader) {
      throw Object.assign(new Error('Production Creative Testing dependencies are unavailable.'), { code: 'creative_testing_dependencies_unavailable', status: 503 });
    }
    const profile = await (stageLogger?.run ? stageLogger.run('google_business_profile_context_loading', () => generationDependencies.businessContextLoader({ userId: activeFixture.user._id, workspace: activeFixture.business._id, connectionId: activeFixture.connection._id, locationId: activeFixture.locationId })) : generationDependencies.businessContextLoader({ userId: activeFixture.user._id, workspace: activeFixture.business._id, connectionId: activeFixture.connection._id, locationId: activeFixture.locationId }));
    if (!profile) throw Object.assign(new Error('Verified Google Business Profile context is unavailable for this workspace location.'), { code: 'creative_testing_profile_context_unavailable', status: 409 });
    const branding = await (stageLogger?.run ? stageLogger.run('workspace_branding_logo_loading', () => generationDependencies.brandingLoader({ workspace: activeFixture.business._id })) : generationDependencies.brandingLoader({ workspace: activeFixture.business._id }));
    if (!branding || (!branding.logoBuffer && !String(branding.businessAddress || '').trim())) {
      throw Object.assign(new Error('Workspace branding and business address are unavailable for Creative Testing.'), { code: 'creative_testing_branding_unavailable', status: 409 });
    }
    settingsModel = WorkspaceAISettings;
    brandingLoader = async () => branding;
    businessContextLoader = async () => profile;
    keywordContextLoader = generationDependencies.keywordContextLoader;
    gemini = generationDependencies.gemini;
    imageGenerator = generationDependencies.imageGenerator;
    recentContentLoader = async ({ workspace, googleConnection, accountId, locationId, limit = 30 }) => ContentDraft.find({ workspace, googleConnection, accountId, locationId, $or: [{ aiGenerated: true }, { status: 'PUBLISHED', 'publication.googlePostId': { $exists: true } }] }).select('title content suggestedCta hashtags topicType generationCategory generationTopic aiGenerationMetadata status').sort({ updatedAt: -1 }).limit(Math.max(5, Number(limit) || 30)).lean();
  } else {
    const settings = { workspace: activeFixture.business._id, logoAssetId: 'development-branding-logo', businessAddress: 'Development test address' };
    settingsModel = { findOne: () => chain(settings) };
    const logoBuffer = await createSyntheticDevelopmentLogo();
    const assetService = { readBuffer: async ({ assetId, workspaceId }) => {
      if (assetId !== settings.logoAssetId || workspaceId !== activeFixture.business._id) throw new Error('Development branding asset scope mismatch.');
      return { buffer: logoBuffer, mimeType: 'image/png' };
    } };
    brandingLoader = createWorkspaceBrandingService({ assetService, settingsModel }).loadForGeneration;
    businessContextLoader = async () => ({ businessName: fixture.business.businessName, description: 'Synthetic development business context.', services: ['Synthetic development service'], targetAudience: 'Development test audience', location: 'Development test address' });
    keywordContextLoader = async () => [];
    gemini = createGeminiService(readAiConfig(providerEnv));
    imageGenerator = createOpenAIImageGenerationService({ config: readOpenAIConfig(providerEnv) });
  }
  const draftModel = createInMemoryModel();
  const mediaModel = createInMemoryModel();
  const usageModel = createInMemoryUsageModel();
  const outputDirectory = creativeTestingOutputDirectory(env);
  const driveMediaService = createDevelopmentMediaAdapter({ mediaModel, outputDirectory });
  const generationService = createGooglePostGenerationService({
    gemini,
    imageGenerator,
    driveMediaService,
    brandingLoader,
    draftModel,
    businessModel: createInMemoryBusinessModel(activeFixture.business),
    settingsModel,
    ...(production ? {} : { workspacePreferencesLoader: async () => ({ businessContext: 'Synthetic development context.', replyTone: 'PROFESSIONAL', generationPreferences: {} }) }),
    businessContextLoader,
    keywordContextLoader,
    ...(recentContentLoader ? { recentContentLoader } : {}),
    mediaModel,
    usageModel,
    generationLimits: { maxTextGenerationsPerDay: 1, maxImageGenerationsPerDay: 1 },
    contentRegenerationLimit: 0,
    stageLogger,
  });
  const result = await runDevelopmentPromotionalImageGenerationTest({ generationService, fixture: activeFixture, draftModel, mediaModel, publicationOperationModel: { findOne: () => chain(null) } });
  return { ...result, media: mediaModel.records.find((item) => String(item._id) === String(result.draft?.mediaAsset)) || null };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runDevelopmentPromotionalImageGenerationTestScript()
    .then((result) => console.log(JSON.stringify({ status: result.status, deduplicated: result.deduplicated, slotKey: result.slotKey, draftId: String(result.draft?._id || '') }, null, 2)))
    .catch((error) => { console.error(`Development promotional image test failed: ${safeError(error)}`); process.exitCode = 1; });
}
