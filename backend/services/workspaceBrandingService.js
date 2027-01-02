import mongoose from 'mongoose';
import sharp from 'sharp';
import Business from '../models/Business.js';
import GooglePostAutomationSettings from '../models/GooglePostAutomationSettings.js';

export const MAX_BRANDING_ADDRESS_LENGTH = 500;
export const MAX_BRANDING_LOGO_BYTES = 5 * 1024 * 1024;
export const MAX_BRANDING_NAME_LENGTH = 120;
export const MAX_BRANDING_PHONE_LENGTH = 40;
export const MAX_BRANDING_EMAIL_LENGTH = 254;
export const MAX_BRANDING_WEBSITE_LENGTH = 2048;
export const MAX_BRANDING_TAGLINE_LENGTH = 240;
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ALLOWED_LOGO_TYPES = new Set(['image/jpeg', 'image/png', 'image/svg+xml']);

export function sanitizeBusinessAddress(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw Object.assign(new Error('Business address must be text.'), { code: 'branding_address_invalid', status: 400 });
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_BRANDING_ADDRESS_LENGTH);
}

function optionalText(value, field, maxLength) {
  if (value === undefined) return undefined;
  if (value === null) return '';
  if (typeof value !== 'string') throw Object.assign(new Error(`${field} must be text.`), { code: `branding_${field}_invalid`, status: 400 });
  const normalized = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\s+/g, ' ').trim();
  if (normalized.length > maxLength) throw Object.assign(new Error(`${field} is too long.`), { code: `branding_${field}_invalid`, status: 400 });
  return normalized;
}

export function sanitizeBrandingEmail(value) {
  const normalized = optionalText(value, 'emailAddress', MAX_BRANDING_EMAIL_LENGTH);
  if (normalized !== undefined && normalized && !EMAIL.test(normalized)) throw Object.assign(new Error('Email address is invalid.'), { code: 'branding_emailAddress_invalid', status: 400 });
  return normalized;
}

export function sanitizeBrandingUrl(value, field = 'websiteUrl') {
  const maxLength = field === 'websiteUrl' ? MAX_BRANDING_WEBSITE_LENGTH : 2048;
  const normalized = optionalText(value, field, maxLength);
  if (normalized !== undefined && normalized) {
    let parsed;
    try { parsed = new URL(normalized); } catch { parsed = null; }
    if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) throw Object.assign(new Error(`${field} must be a valid HTTP(S) URL.`), { code: `branding_${field}_invalid`, status: 400 });
  }
  return normalized;
}

export function sanitizeBrandingPhone(value) {
  const normalized = optionalText(value, 'phoneNumber', MAX_BRANDING_PHONE_LENGTH);
  if (normalized !== undefined && normalized && (!/^[+\d][\d\s().-]{6,38}$/.test(normalized) || normalized.replace(/\D/g, '').length < 7)) {
    throw Object.assign(new Error('Phone number is invalid.'), { code: 'branding_phoneNumber_invalid', status: 400 });
  }
  return normalized;
}

export function sanitizeBrandingColor(value, field) {
  const normalized = optionalText(value, field, 7);
  if (normalized !== undefined && normalized && !HEX_COLOR.test(normalized)) throw Object.assign(new Error(`${field} must be a six-digit hex colour.`), { code: `branding_${field}_invalid`, status: 400 });
  return normalized;
}

function sanitizeSocialLinks(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Object.assign(new Error('Social links must be an object.'), { code: 'branding_socialLinks_invalid', status: 400 });
  return {
    instagram: sanitizeBrandingUrl(value.instagram, 'instagram') || '',
    facebook: sanitizeBrandingUrl(value.facebook, 'facebook') || '',
    linkedin: sanitizeBrandingUrl(value.linkedin, 'linkedin') || '',
  };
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

export function createWorkspaceBrandingService({ assetService, settingsModel = GooglePostAutomationSettings, businessModel = Business } = {}) {
  const get = async (workspaceId) => {
    if (!mongoose.isObjectIdOrHexString(String(workspaceId))) throw Object.assign(new Error('A valid workspace is required.'), { code: 'workspace_invalid', status: 400 });
    const settings = await settingsModel.findOne({ workspace: workspaceId }).select('workspace logoUrl logoAssetId businessName businessAddress phoneNumber emailAddress websiteUrl tagline primaryBrandColor secondaryBrandColor socialLinks').lean();
    let workspaceBusiness = null;
    if (!settings?.businessName && businessModel?.findById && mongoose.connection.readyState === 1) workspaceBusiness = await businessModel.findById(workspaceId).select('businessName').lean();
    return {
      workspace: workspaceId,
      logoUrl: settings?.logoUrl || null,
      logoAssetId: settings?.logoAssetId || null,
      businessName: settings?.businessName || workspaceBusiness?.businessName || '',
      businessNameOverride: settings?.businessName || '',
      businessAddress: settings?.businessAddress || '',
      phoneNumber: settings?.phoneNumber || '',
      emailAddress: settings?.emailAddress || '',
      websiteUrl: settings?.websiteUrl || '',
      tagline: settings?.tagline || '',
      primaryBrandColor: settings?.primaryBrandColor || '',
      secondaryBrandColor: settings?.secondaryBrandColor || '',
      socialLinks: { instagram: settings?.socialLinks?.instagram || '', facebook: settings?.socialLinks?.facebook || '', linkedin: settings?.socialLinks?.linkedin || '' },
    };
  };
  const save = async ({ workspaceId, userId, connectionId, businessName, address, phoneNumber, emailAddress, websiteUrl, tagline, primaryBrandColor, secondaryBrandColor, socialLinks, file, removeLogo = false }) => {
    const nextBusinessName = optionalText(businessName, 'businessName', MAX_BRANDING_NAME_LENGTH);
    const businessAddress = address === undefined ? undefined : sanitizeBusinessAddress(address);
    const nextPhoneNumber = sanitizeBrandingPhone(phoneNumber);
    const nextEmailAddress = sanitizeBrandingEmail(emailAddress);
    const nextWebsiteUrl = sanitizeBrandingUrl(websiteUrl);
    const nextTagline = optionalText(tagline, 'tagline', MAX_BRANDING_TAGLINE_LENGTH);
    const nextPrimaryBrandColor = sanitizeBrandingColor(primaryBrandColor, 'primaryBrandColor');
    const nextSecondaryBrandColor = sanitizeBrandingColor(secondaryBrandColor, 'secondaryBrandColor');
    const nextSocialLinks = sanitizeSocialLinks(socialLinks);
    const current = await settingsModel.findOne({ workspace: workspaceId }).select('logoUrl logoAssetId businessName businessAddress phoneNumber emailAddress websiteUrl tagline primaryBrandColor secondaryBrandColor socialLinks').lean();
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
    const optionalUpdates = Object.fromEntries(Object.entries({ businessName: nextBusinessName, businessAddress, phoneNumber: nextPhoneNumber, emailAddress: nextEmailAddress, websiteUrl: nextWebsiteUrl, tagline: nextTagline, primaryBrandColor: nextPrimaryBrandColor, secondaryBrandColor: nextSecondaryBrandColor, socialLinks: nextSocialLinks }).filter(([, value]) => value !== undefined));
    const update = { $set: { ...nextLogo, ...optionalUpdates, updatedBy: userId }, $setOnInsert: { workspace: workspaceId } };
    const saved = await settingsModel.findOneAndUpdate({ workspace: workspaceId }, update, { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }).lean();
    const oldAssetId = current?.logoAssetId && String(current.logoAssetId) !== String(nextLogo.logoAssetId) ? current.logoAssetId : null;
    if (oldAssetId && assetService?.remove) await assetService.remove({ id: oldAssetId, workspaceId, userId }).catch(() => {});
    const effectiveBusinessName = saved.businessName || (businessModel?.findById && mongoose.connection.readyState === 1 ? (await businessModel.findById(workspaceId).select('businessName').lean())?.businessName : '') || '';
    return { settings: { workspace: saved.workspace, logoUrl: saved.logoUrl || null, logoAssetId: saved.logoAssetId || null, businessName: effectiveBusinessName, businessNameOverride: saved.businessName || '', businessAddress: saved.businessAddress || '', phoneNumber: saved.phoneNumber || '', emailAddress: saved.emailAddress || '', websiteUrl: saved.websiteUrl || '', tagline: saved.tagline || '', primaryBrandColor: saved.primaryBrandColor || '', secondaryBrandColor: saved.secondaryBrandColor || '', socialLinks: saved.socialLinks || { instagram: '', facebook: '', linkedin: '' } }, replacementAssetId };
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
