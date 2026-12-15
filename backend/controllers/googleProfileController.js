import mongoose from 'mongoose';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import { hasLinkedGoogleLocation } from '../middleware/tenantMiddleware.js';
import { ConnectionResolutionError, resolveWorkspaceConnection } from '../services/googleConnectionResolver.js';
import { googleBusinessProfileClient } from '../services/googleBusinessProfileClient.js';

const allowed = new Set(['description', 'websiteUri', 'primaryPhone', 'additionalPhones']);

function parsePhoneUpdate(body, profile, updateMask) {
  const hasPrimary = body.primaryPhone !== undefined;
  const hasAdditional = body.additionalPhones !== undefined;
  if (!hasPrimary && !hasAdditional) return;
  if (!hasPrimary || !hasAdditional) return { error: 'Provide both the primary phone and additional phone numbers.' };
  if (typeof body.primaryPhone !== 'string' || body.primaryPhone.trim().length < 3 || body.primaryPhone.trim().length > 30) return { error: 'Primary phone must be between 3 and 30 characters.' };
  if (!Array.isArray(body.additionalPhones) || body.additionalPhones.length > 2) return { error: 'Provide no more than two additional phone numbers.' };
  const additionalPhones = body.additionalPhones.map((phone) => {
    if (typeof phone !== 'string') return undefined;
    const value = phone.trim();
    if (!value) return null;
    return value.length >= 3 && value.length <= 30 ? value : undefined;
  });
  if (additionalPhones.some((phone) => phone === undefined)) return { error: 'Each additional phone must be between 3 and 30 characters.' };
  profile.phoneNumbers = { primaryPhone: body.primaryPhone.trim(), additionalPhones: additionalPhones.filter(Boolean) };
  updateMask.push('phoneNumbers');
}

export function parseProfileUpdate(body) {
  if (!body || body.confirmed !== true) return { error: 'Confirm the profile changes before saving.' };
  const profile = {};
  const updateMask = [];
  if (body.description !== undefined) {
    if (typeof body.description !== 'string' || body.description.trim().length > 750) return { error: 'Description must be text up to 750 characters.' };
    profile.profile = { description: body.description.trim() };
    updateMask.push('profile.description');
  }
  if (body.websiteUri !== undefined) {
    if (typeof body.websiteUri !== 'string' || body.websiteUri.length > 2048 || !/^https:\/\//i.test(body.websiteUri)) return { error: 'Website must be a valid HTTPS URL.' };
    profile.websiteUri = body.websiteUri.trim();
    updateMask.push('websiteUri');
  }
  const phoneError = parsePhoneUpdate(body, profile, updateMask);
  if (phoneError) return phoneError;
  if (!updateMask.length || Object.keys(body).some((key) => !['confirmed', ...allowed].includes(key))) return { error: 'Provide at least one supported profile field.' };
  return { profile, updateMask };
}

function providerFailure(res, result) {
  const status = result?.providerError?.response?.status;
  if (status === 403) return res.status(403).json({ error: 'Google denied this profile update. Check account permissions and API access.', code: 'google_permission_denied' });
  if (status === 404) return res.status(404).json({ error: 'Google could not find the selected location.', code: 'location_not_found' });
  if (status === 429) return res.status(429).json({ error: 'Google rate limit reached. Try again later.', code: 'google_rate_limited' });
  return res.status(502).json({ error: 'Google did not confirm the profile update. Try again shortly.', code: 'profile_update_unconfirmed' });
}

function safeProviderDiagnostics(error) {
  const body = error?.response?.data?.error ?? error?.response?.data;
  const details = Array.isArray(body?.details) ? body.details : [];
  const fieldViolations = details.flatMap((detail) => Array.isArray(detail?.fieldViolations) ? detail.fieldViolations : [])
    .map((item) => ({
      field: typeof item?.field === 'string' ? item.field.slice(0, 120) : undefined,
      description: typeof item?.description === 'string' ? item.description.slice(0, 240) : undefined,
    }))
    .filter((item) => item.field || item.description);
  const providerMessage = String(body?.message ?? error?.message ?? 'provider request failed')
    .replace(/https?:\/\/[^\s]+/gi, '[endpoint]')
    .replace(/bearer\s+[^\s]+/gi, 'Bearer [redacted]')
    .slice(0, 240);
  return {
    httpStatus: Number.isFinite(Number(error?.response?.status)) ? Number(error.response.status) : undefined,
    providerCode: typeof body?.status === 'string' ? body.status.slice(0, 80) : (typeof body?.code === 'string' ? body.code.slice(0, 80) : undefined),
    providerMessage,
    fieldViolations,
  };
}

function normalizeUpdateResult(result) {
  const nested = result?.data;
  const providerError = result?.providerError ?? nested?.providerError;
  let location = result?.data?.data ?? result?.data;
  if (location?.providerError) location = undefined;
  if (!location && result && typeof result === 'object' && result.name) location = result;
  const httpStatus = providerError?.response?.status ?? result?.status ?? nested?.status;
  const responseShape = result === null ? 'null' : Array.isArray(result) ? 'array' : typeof result;
  if (providerError) console.warn('Google profile update provider error', safeProviderDiagnostics(providerError));
  console.info('Google profile update response', {
    httpStatus: Number.isFinite(Number(httpStatus)) ? Number(httpStatus) : undefined,
    responseShape,
    wrappedData: Boolean(result && Object.prototype.hasOwnProperty.call(result, 'data')),
    nestedData: Boolean(nested && Object.prototype.hasOwnProperty.call(nested, 'data')),
    hasLocationName: Boolean(location?.name),
    hasProviderError: Boolean(providerError),
  });
  return { providerError, location };
}

export function createGoogleProfileController(connection, profile = googleBusinessProfileClient) {
  return {
    update: async (req, res) => {
      const { businessId, accountId, locationId } = req.params;
      if (!mongoose.isObjectIdOrHexString(businessId) || !/^[A-Za-z0-9_-]{1,128}$/.test(accountId) || !/^[A-Za-z0-9_-]{1,128}$/.test(locationId)) return res.status(400).json({ error: 'Choose a valid business, account and location.' });
      const parsed = parseProfileUpdate(req.body);
      if (parsed.error) return res.status(400).json({ error: parsed.error });
      let selected;
      try { selected = await resolveWorkspaceConnection({ userId: req.user._id, workspaceId: businessId, connectionId: req.query.connectionId }); }
      catch (error) { if (error instanceof ConnectionResolutionError) return res.status(error.status).json({ error: error.message, code: error.code }); throw error; }
      if (!await hasLinkedGoogleLocation(businessId, req.user._id, accountId, locationId)) return res.status(409).json({ error: 'The selected Google location is not linked to this business.', code: 'location_not_linked' });
      const link = await GoogleLocationLink.findOne({ workspace: businessId, accountResource: `accounts/${accountId}`, locationResource: `accounts/${accountId}/locations/${locationId}`, status: 'linked' }).select('googleConnection').lean();
      if (!link || String(link.googleConnection) !== String(selected.connectionId)) return res.status(409).json({ error: 'The selected connection is not linked to this location.', code: 'connection_location_mismatch' });
      const result = await connection.withAccessToken(req.user._id, (access) => profile.updateLocation(access, locationId, parsed.profile, parsed.updateMask), { workspace: businessId, connectionId: selected.connectionId });
      if (result.connectionStatus) return res.status(409).json({ error: 'Reconnect Google before editing this profile.', code: result.connectionStatus });
      const normalized = normalizeUpdateResult(result);
      if (normalized.providerError) return providerFailure(res, { providerError: normalized.providerError });
      const location = normalized.location;
      if (!location?.name) return res.status(502).json({ error: 'Google did not confirm the profile update.', code: 'profile_update_unconfirmed' });
      return res.json({ location, updatedFields: parsed.updateMask });
    },
  };
}
