import dotenv from 'dotenv';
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

function safeError(error) {
  return String(error?.message || error || 'Development promotional image test failed')
    .replace(/bearer\s+[^\s]+/ig, 'Bearer [redacted]')
    .slice(0, 500);
}

export async function runDevelopmentPromotionalImageGenerationTestScript({ env = process.env } = {}) {
  assertDevelopmentPromotionalImageTestEnvironment(env);
  const providerEnv = developmentProviderEnv(env);
  const settings = { workspace: fixture.business._id, logoAssetId: 'development-branding-logo', businessAddress: 'Development test address' };
  const settingsModel = { findOne: () => chain(settings) };
  const logoBuffer = await createSyntheticDevelopmentLogo();
  const assetService = { readBuffer: async ({ assetId, workspaceId }) => {
    if (assetId !== settings.logoAssetId || workspaceId !== fixture.business._id) throw new Error('Development branding asset scope mismatch.');
    return { buffer: logoBuffer, mimeType: 'image/png' };
  } };
  const brandingLoader = createWorkspaceBrandingService({ assetService, settingsModel }).loadForGeneration;
  const draftModel = createInMemoryModel();
  const mediaModel = createInMemoryModel();
  const usageModel = createInMemoryUsageModel();
  const outputDirectory = creativeTestingOutputDirectory(env);
  const driveMediaService = createDevelopmentMediaAdapter({ mediaModel, outputDirectory });
  const gemini = createGeminiService(readAiConfig(providerEnv));
  const imageGenerator = createOpenAIImageGenerationService({ config: readOpenAIConfig(providerEnv) });
  const generationService = createGooglePostGenerationService({
    gemini,
    imageGenerator,
    driveMediaService,
    brandingLoader,
    draftModel,
    businessModel: createInMemoryBusinessModel(fixture.business),
    settingsModel,
    workspacePreferencesLoader: async () => ({ businessContext: 'Synthetic development context.', replyTone: 'PROFESSIONAL', generationPreferences: {} }),
    businessContextLoader: async () => ({ businessName: fixture.business.businessName, description: 'Synthetic development business context.', services: ['Synthetic development service'], targetAudience: 'Development test audience', location: 'Development test address' }),
    keywordContextLoader: async () => [],
    mediaModel,
    usageModel,
    generationLimits: { maxTextGenerationsPerDay: 1, maxImageGenerationsPerDay: 1 },
    contentRegenerationLimit: 0,
  });
  const result = await runDevelopmentPromotionalImageGenerationTest({ generationService, fixture, draftModel, mediaModel, publicationOperationModel: { findOne: () => chain(null) } });
  return { ...result, media: mediaModel.records.find((item) => String(item._id) === String(result.draft?.mediaAsset)) || null };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runDevelopmentPromotionalImageGenerationTestScript()
    .then((result) => console.log(JSON.stringify({ status: result.status, deduplicated: result.deduplicated, slotKey: result.slotKey, draftId: String(result.draft?._id || '') }, null, 2)))
    .catch((error) => { console.error(`Development promotional image test failed: ${safeError(error)}`); process.exitCode = 1; });
}
