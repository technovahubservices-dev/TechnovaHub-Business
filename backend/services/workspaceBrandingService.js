import mongoose from 'mongoose';
import sharp from 'sharp';
import GooglePostAutomationSettings from '../models/GooglePostAutomationSettings.js';

export const MAX_BRANDING_ADDRESS_LENGTH = 500;
export const MAX_BRANDING_LOGO_BYTES = 5 * 1024 * 1024;
const ALLOWED_LOGO_TYPES = new Set(['image/jpeg', 'image/png', 'image/svg+xml']);

export function sanitizeBusinessAddress(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw Object.assign(new Error('Business address must be text.'), { code: 'branding_address_invalid', status: 400 });
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_BRANDING_ADDRESS_LENGTH);
}

async function validateLogo(file) {
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0 || file.buffer.length > MAX_BRANDING_LOGO_BYTES) {
    throw Object.assign(new Error('Logo must be no larger than 5 MB.'), { code: 'branding_logo_invalid', status: 400 });
  }
  const declared = String(file.mimetype || '').toLowerCase();
  if (!ALLOWED_LOGO_TYPES.has(declared)) throw Object.assign(new Error('Logo must be a PNG, JPG/JPEG, or SVG image.'), { code: 'branding_logo_invalid', status: 400 });
  if (declared === 'image/svg+xml') {
    const text = file.buffer.toString('utf8');
    if (!/^\s*<svg[\s>]/i.test(text) || /<(?:script|foreignObject)\b/i.test(text) || /\s(?:href|xlink:href)\s*=\s*["']https?:/i.test(text)) {
      throw Object.assign(new Error('The SVG logo contains unsupported content.'), { code: 'branding_logo_invalid', status: 400 });
    }
    return { mimeType: declared, width: null, height: null };
  }
  const metadata = await sharp(file.buffer, { failOn: 'error' }).metadata().catch(() => null);
  const formatMime = { jpeg: 'image/jpeg', png: 'image/png' }[metadata?.format];
  if (!formatMime || formatMime !== declared) throw Object.assign(new Error('The logo content does not match its declared image type.'), { code: 'branding_logo_invalid', status: 400 });
  return { mimeType: formatMime, width: metadata.width, height: metadata.height };
}

export function createWorkspaceBrandingService({ assetService, settingsModel = GooglePostAutomationSettings } = {}) {
  const get = async (workspaceId) => {
    if (!mongoose.isObjectIdOrHexString(String(workspaceId))) throw Object.assign(new Error('A valid workspace is required.'), { code: 'workspace_invalid', status: 400 });
    const settings = await settingsModel.findOne({ workspace: workspaceId }).select('workspace logoUrl logoAssetId businessAddress').lean();
    return { workspace: workspaceId, logoUrl: settings?.logoUrl || null, logoAssetId: settings?.logoAssetId || null, businessAddress: settings?.businessAddress || '' };
  };
  const save = async ({ workspaceId, userId, connectionId, address, file, removeLogo = false }) => {
    const businessAddress = address === undefined ? undefined : sanitizeBusinessAddress(address);
    const current = await settingsModel.findOne({ workspace: workspaceId }).select('logoUrl logoAssetId businessAddress').lean();
    let nextLogo = { logoUrl: current?.logoUrl || null, logoAssetId: current?.logoAssetId || null };
    let replacementAssetId;
    if (file) {
      if (!assetService?.uploadForWorkspace) throw Object.assign(new Error('Permanent media storage is not configured.'), { code: 'branding_storage_unavailable', status: 503 });
      const validated = await validateLogo(file);
      // MediaAsset intentionally stores raster formats only. Safe SVG input is
      // rasterized before it reaches Drive, preventing active SVG content from
      // being served back to browsers while preserving the logo appearance.
      const uploadBuffer = validated.mimeType === 'image/svg+xml' ? await sharp(file.buffer, { failOn: 'error' }).png().toBuffer() : file.buffer;
      const uploadMimeType = validated.mimeType === 'image/svg+xml' ? 'image/png' : validated.mimeType;
      const extension = uploadMimeType === 'image/jpeg' ? 'jpg' : 'png';
      const uploaded = await assetService.uploadForWorkspace({ workspaceId, connectionId, userId, buffer: uploadBuffer, filename: `branding-logo.${extension}`, mimeType: uploadMimeType, size: uploadBuffer.length, width: validated.width, height: validated.height });
      nextLogo = { logoUrl: uploaded.url || uploaded.publicUrl || null, logoAssetId: uploaded._id };
      replacementAssetId = uploaded._id;
    } else if (removeLogo) nextLogo = { logoUrl: null, logoAssetId: null };
    const update = { $set: { ...nextLogo, ...(businessAddress === undefined ? {} : { businessAddress }), updatedBy: userId }, $setOnInsert: { workspace: workspaceId } };
    const saved = await settingsModel.findOneAndUpdate({ workspace: workspaceId }, update, { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }).lean();
    const oldAssetId = current?.logoAssetId && String(current.logoAssetId) !== String(nextLogo.logoAssetId) ? current.logoAssetId : null;
    if (oldAssetId && assetService?.remove) await assetService.remove({ id: oldAssetId, workspaceId, userId }).catch(() => {});
    return { settings: { workspace: saved.workspace, logoUrl: saved.logoUrl || null, logoAssetId: saved.logoAssetId || null, businessAddress: saved.businessAddress || '' }, replacementAssetId };
  };
  const loadForGeneration = async (workspaceOrScope) => {
    const workspaceId = workspaceOrScope && typeof workspaceOrScope === 'object'
      ? workspaceOrScope.workspace
      : workspaceOrScope;
    const branding = await get(workspaceId);
    if (!branding.logoAssetId || !assetService?.readBuffer) return branding;
    try {
      const asset = await assetService.readBuffer({ assetId: branding.logoAssetId, workspaceId });
      return { ...branding, logoBuffer: asset.buffer, logoMimeType: asset.mimeType };
    } catch (error) {
      throw Object.assign(new Error('The configured workspace logo could not be retrieved.'), { code: 'branding_logo_unavailable', status: 409, cause: error });
    }
  };
  return { get, save, loadForGeneration };
}
