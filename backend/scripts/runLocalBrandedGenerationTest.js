import dotenv from 'dotenv';
import mongoose from 'mongoose';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, writeFile } from 'node:fs/promises';
import { google } from 'googleapis';
import Business from '../models/Business.js';
import GoogleConnection from '../models/GoogleConnection.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import GooglePostAutomationSettings from '../models/GooglePostAutomationSettings.js';
import MediaAsset from '../models/MediaAsset.js';
import { readAiConfig } from '../config/ai.js';
import { readGoogleConfig } from '../config/google.js';
import { readOpenAIConfig } from '../config/openai.js';
import { decryptToken } from '../utils/tokenEncryption.js';
import { createGeminiService } from '../services/geminiService.js';
import { createOpenAIImageGenerationService } from '../services/openaiImageGenerationService.js';
import { createWorkspaceBrandingService } from '../services/workspaceBrandingService.js';
import { composeBrandedImage } from '../services/brandingImageCompositionService.js';
import { buildOpenAIImagePrompt } from '../services/googlePostGenerationService.js';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(scriptDirectory, '../.env') });

const DEFAULT_TARGET = Object.freeze({
  workspaceId: '6b22797aab001075b8fd8de8',
  connectionId: '6b228846f7aedb4786fcdc53',
  accountId: '110438283449114146023',
  locationId: '931040112113679955',
});
const MAX_LOGO_BYTES = 5 * 1024 * 1024;
const SUPPORTED_LOGO_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

function arg(name) {
  const prefix = `--${name}=`;
  const item = process.argv.find((value) => value.startsWith(prefix));
  return item ? item.slice(prefix.length) : undefined;
}

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

function safeError(error) {
  return String(error?.message || error || 'Local branded generation test failed')
    .replace(/bearer\s+[^\s]+/ig, 'Bearer [redacted]')
    .replace(/mongodb(?:\+srv)?:\/\/[^\s]+/ig, '[mongodb-uri]')
    .replace(/https?:\/\/[^\s]+/ig, '[endpoint]')
    .slice(0, 500);
}

function requireExecutionGuard() {
  if (!hasFlag('execute') || !hasFlag('development-only')) {
    throw new Error('Refusing provider calls. Use --execute --development-only for this local-only test.');
  }
  if (String(process.env.NODE_ENV || '').toLowerCase() === 'production') {
    throw new Error('Refusing to run the local provider test with NODE_ENV=production.');
  }
  if (process.env.LOCAL_BRANDED_GENERATION_TEST !== 'true') {
    throw new Error('Set LOCAL_BRANDED_GENERATION_TEST=true in the local process before execution.');
  }
}

function targetFromArgs() {
  return {
    workspaceId: arg('workspace') || DEFAULT_TARGET.workspaceId,
    connectionId: arg('connection') || DEFAULT_TARGET.connectionId,
    accountId: arg('account') || DEFAULT_TARGET.accountId,
    locationId: arg('location') || DEFAULT_TARGET.locationId,
  };
}

function parseGeminiResult(raw) {
  const text = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let value;
  try { value = JSON.parse(text); } catch { throw new Error('Gemini returned non-JSON test content.'); }
  const title = typeof value.title === 'string' ? value.title.trim().slice(0, 100) : '';
  const content = typeof value.content === 'string' ? value.content.trim().slice(0, 1500) : '';
  const imageDescription = typeof value.imageDescription === 'string' ? value.imageDescription.trim().slice(0, 900) : '';
  if (!content || !imageDescription) throw new Error('Gemini response did not contain caption and imageDescription.');
  return { title, content, imageDescription, suggestedCta: typeof value.suggestedCta === 'string' ? value.suggestedCta.trim().slice(0, 240) : '' };
}

async function readLogoBuffer({ assetId, workspaceId, drive, asset }) {
  if (!assetId) return null;
  if (!asset || String(asset.workspace) !== String(workspaceId) || asset.status !== 'ready' || !asset.driveFileId) {
    throw new Error('The configured branding logo asset is unavailable for this workspace.');
  }
  const mimeType = String(asset.mimeType || '').toLowerCase();
  if (!SUPPORTED_LOGO_TYPES.has(mimeType) || Number(asset.size) > MAX_LOGO_BYTES) throw new Error('The configured branding logo is not a supported image.');
  const metadata = (await drive.files.get({ fileId: asset.driveFileId, fields: 'id,mimeType,size,appProperties,trashed' })).data;
  if (metadata.id !== asset.driveFileId || metadata.trashed || metadata.appProperties?.technovahubWorkspace !== String(workspaceId)) {
    throw new Error('The branding logo is not owned by this workspace.');
  }
  if (String(metadata.mimeType || '').toLowerCase() !== mimeType || Number(metadata.size) > MAX_LOGO_BYTES) throw new Error('The branding logo metadata is invalid.');
  const response = await drive.files.get({ fileId: asset.driveFileId, alt: 'media' }, { responseType: 'stream' });
  const chunks = [];
  let total = 0;
  for await (const chunk of response.data) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_LOGO_BYTES) throw new Error('The branding logo exceeds the size limit.');
    chunks.push(buffer);
  }
  if (!total) throw new Error('The branding logo is empty.');
  return Buffer.concat(chunks);
}

function verifiedContext({ business, link, address }) {
  return {
    businessName: business.businessName,
    location: address,
    locationName: link?.displayName || '',
    approvedWorkspaceContext: address ? `Verified business address: ${address}` : '',
  };
}

function geminiPrompt({ business, address }) {
  return [
    'Return ONLY JSON with keys title, content, suggestedCta, hashtags, and imageDescription.',
    'Create one useful, professional Google Business Profile post for the verified business below.',
    'Use only the supplied verified facts. Do not invent services, products, features, prices, offers, testimonials, guarantees, rankings, certifications, dates, links, or outcomes.',
    'Avoid a generic company introduction. Use a practical, business-relevant angle and keep the caption concise.',
    `Verified business name: ${JSON.stringify(business.businessName)}.`,
    `Verified address: ${JSON.stringify(address || 'No address is available; do not invent one.')}.`,
    'The imageDescription must describe an artwork concept matching the caption without adding unsupported claims or text.',
  ].join(' ');
}

async function main() {
  const target = targetFromArgs();
  requireExecutionGuard();
  const mongoUri = String(process.env.MONGODB_URI || '').trim();
  if (!mongoUri) throw new Error('MONGODB_URI is required in the local environment.');
  const googleConfig = readGoogleConfig(process.env);
  if (!googleConfig?.encryptionKey) throw new Error('Google token encryption is not configured.');

  await mongoose.connect(mongoUri, { autoIndex: false, serverSelectionTimeoutMS: 10_000, connectTimeoutMS: 10_000 });
  try {
    const [business, connection, link] = await Promise.all([
      Business.findById(target.workspaceId).select('businessName').lean(),
      GoogleConnection.findOne({ _id: target.connectionId, workspace: target.workspaceId }).select('+credentials user workspace reconnectRequired disconnectPending').lean(),
      GoogleLocationLink.findOne({ workspace: target.workspaceId, googleConnection: target.connectionId, accountResource: `accounts/${target.accountId}`, locationResource: `accounts/${target.accountId}/locations/${target.locationId}`, status: 'linked' }).select('displayName address').lean(),
    ]);
    if (!business) throw new Error('The target workspace was not found.');
    if (!connection?.credentials?.access || connection.reconnectRequired || connection.disconnectPending) throw new Error('The target Google connection is not available.');
    if (new Date(connection.credentials.expiresAt).getTime() <= Date.now()) throw new Error('The Google access token is expired; refusing refresh or persistence in this runner.');
    if (!link) throw new Error('The target Google location is not linked to this workspace connection.');
    const accessToken = decryptToken(connection.credentials.access, googleConfig.encryptionKey, `google:${connection.user}:access`);
    const auth = new google.auth.OAuth2();
    auth.setCredentials({ access_token: accessToken });
    const drive = google.drive({ version: 'v3', auth });
    const settings = GooglePostAutomationSettings.findOne({ workspace: target.workspaceId }).select('businessAddress logoAssetId').lean();
    const brandingSettings = await settings;
    const logoAsset = brandingSettings?.logoAssetId ? await MediaAsset.findOne({ _id: brandingSettings.logoAssetId, workspace: target.workspaceId }).select('workspace driveFileId mimeType size status').lean() : null;
    const assetService = { readBuffer: async ({ assetId, workspaceId }) => ({ buffer: await readLogoBuffer({ assetId, workspaceId, drive, asset: logoAsset }), mimeType: logoAsset?.mimeType }) };
    const branding = await createWorkspaceBrandingService({ assetService }).loadForGeneration(target.workspaceId);
    if (!branding.logoBuffer || !String(branding.businessAddress || '').trim()) throw new Error('Saved workspace branding must contain both a readable logo and a business address for this branded test.');

    const address = String(branding.businessAddress).trim();
    const aiConfig = readAiConfig(process.env);
    const gemini = createGeminiService(aiConfig);
    const generated = parseGeminiResult(await gemini.generate(geminiPrompt({ business, address })));
    const openAIConfig = readOpenAIConfig(process.env);
    const imageGenerator = createOpenAIImageGenerationService({ config: openAIConfig });
    const prompt = buildOpenAIImagePrompt({
      safetyPrefix: 'Do not generate unsupported claims or text. A trusted backend will add the original logo and exact address.',
      verifiedContext: verifiedContext({ business, link, address }),
      imageDescription: generated.imageDescription,
      title: generated.title,
      content: generated.content,
      topicPlan: { family: 'BUSINESS_RELEVANT', topic: generated.title || 'business-relevant educational promotion', label: 'business-specific promotional artwork', format: 'professional square promotional visual' },
      topicFamily: 'BUSINESS_RELEVANT',
      brandingAddress: address,
    });
    const image = await imageGenerator.generate({ prompt, workspace: target.workspaceId, generationKey: `local-branded-test-${Date.now()}`, retryLimit: 0 });
    const finalBuffer = await composeBrandedImage({ backgroundBuffer: image.buffer, logoBuffer: branding.logoBuffer, businessAddress: address, outputFormat: image.format });
    const outputDir = path.resolve(arg('output-dir') || path.resolve(scriptDirectory, '../local-test-output'));
    await mkdir(outputDir, { recursive: true });
    const extension = image.format === 'jpeg' ? 'jpg' : image.format;
    const outputPath = path.join(outputDir, `google-post-branded-test-${new Date().toISOString().replace(/[:.]/g, '-')}.${extension}`);
    await writeFile(outputPath, finalBuffer);
    console.log(JSON.stringify({
      caption: { title: generated.title, content: generated.content, suggestedCta: generated.suggestedCta },
      imagePath: outputPath,
      providerResults: {
        geminiModel: gemini.model,
        openAIModel: image.model,
        openAIRequestId: image.requestId || null,
        openAIUsage: image.usage || null,
        openAICost: image.cost ?? null,
        imageFormat: image.format,
        imageBytes: finalBuffer.length,
      },
      safeguards: { mongoWrites: false, publication: false, quotaClaims: false, tokenRefresh: false },
    }, null, 2));
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error) => {
  console.error(`Local branded generation test failed: ${safeError(error)}`);
  process.exitCode = 1;
});
