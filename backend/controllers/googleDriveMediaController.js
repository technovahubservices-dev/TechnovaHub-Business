import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import GoogleConnection from '../models/GoogleConnection.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import { createGoogleDriveMediaService, driveProviderDiagnostics } from '../services/googleDriveMediaService.js';
import { recordAudit } from '../services/auditService.js';

export function normalizeGoogleScopeId(value) {
  if (typeof value !== 'string') return '';
  const parts = value.split('/').filter(Boolean);
  return parts.at(-1) || '';
}
const scope = (req) => ({ workspaceId: req.tenant.businessId, connectionId: req.body?.connectionId || req.query?.connectionId, accountId: normalizeGoogleScopeId(req.body?.accountId || req.query?.accountId), locationId: normalizeGoogleScopeId(req.body?.locationId || req.query?.locationId), userId: req.user._id });
async function assertScope(values) {
  if (!values.connectionId || !values.accountId || !values.locationId) throw Object.assign(new Error('A Google connection, account and location are required.'), { status: 400, code: 'location_scope_required' });
  const linked = await GoogleLocationLink.findOne({ workspace: values.workspaceId, googleConnection: values.connectionId, accountResource: `accounts/${values.accountId}`, locationResource: `accounts/${values.accountId}/locations/${values.locationId}`, status: 'linked' }).select('_id').lean();
  const connection = await GoogleConnection.findOne({ _id: values.connectionId, workspace: values.workspaceId }).select('_id').lean();
  if (!linked || !connection) throw Object.assign(new Error('The selected Google location is not linked to this workspace connection.'), { status: 403, code: 'location_not_linked' });
}

function providerStatus(error) {
  const value = error?.response?.status ?? error?.status ?? error?.code;
  return Number.isFinite(Number(value)) ? Number(value) : undefined;
}

function providerCode(error) {
  return error?.response?.data?.error?.errors?.[0]?.reason
    || error?.response?.data?.errors?.[0]?.reason
    || error?.response?.data?.error?.status
    || error?.response?.data?.error?.reason
    || error?.response?.data?.error?.code
    || (typeof error?.code === 'string' ? error.code : undefined);
}

const DATABASE_UNAVAILABLE_NAMES = new Set(['MongoNetworkError', 'MongoNotConnectedError', 'MongoServerSelectionError', 'MongoTopologyClosedError']);
function isDatabaseUnavailable(error) {
  if (!error) return false;
  if (DATABASE_UNAVAILABLE_NAMES.has(error.name)) return true;
  return error.cause && error.cause !== error ? isDatabaseUnavailable(error.cause) : false;
}

export function mediaErrorResponse(error) {
  if (error?.code === 'admin_required') return { status: 403, code: error.code, error: error.message };
  if (isDatabaseUnavailable(error)) return { status: 503, code: 'database_unavailable', error: 'The database is temporarily unavailable. Please retry.' };
  const status = providerStatus(error);
  if (error?.code === 'drive_scope_required' || status === 401) return { status: 409, code: 'drive_reauthorization_required', error: 'Reconnect Google to grant Google Drive access.' };
  if (status === 403) return { status: 502, code: 'drive_provider_forbidden', error: 'Google Drive denied access for this connection. Verify Drive API access and reauthorize Google if required.' };
  if (error?.code === 'location_not_linked') return { status: error.status || 403, code: error.code, error: error.message };
  if (error?.status && typeof error.code === 'string') return { status: error.status, code: error.code, error: error.message };
  return { status: error?.status || 502, code: typeof error?.code === 'string' ? error.code : 'drive_media_failed', error: 'Google Drive media request failed.' };
}

export function createGoogleDriveMediaController({ connectionService, mediaService, auditRecorder = recordAudit } = {}) {
  const service = mediaService || (connectionService ? createGoogleDriveMediaService({ connectionService }) : null);
  const fail = (res, error, requestId) => {
    const mapped = mediaErrorResponse(error);
    const correlationId = requestId || error?.driveRequestId;
    if (error?.response || error?.driveStage) console.warn('Google Drive media provider request failed', driveProviderDiagnostics(error, error?.driveStage || 'drive_request', correlationId));
    return res.status(mapped.status).json({ error: mapped.error, code: mapped.code, ...(correlationId ? { requestId: String(correlationId) } : {}) });
  };
  const requireValidMediaId = (id) => {
    if (!mongoose.isObjectIdOrHexString(id)) throw Object.assign(new Error('A valid media ID is required.'), { status: 400, code: 'invalid_media_id' });
  };
  const requireReviewAccess = (req) => {
    if (req.tenant.role !== 'business_owner' && req.tenant.role !== 'administrator') throw Object.assign(new Error('Administrator access is required to review media.'), { status: 403, code: 'admin_required' });
  };
  const auditReview = (media, req, action) => {
    if (!auditRecorder || !media?._id) return;
    void Promise.resolve().then(() => auditRecorder({
      workspace: req.tenant.businessId,
      actor: req.user._id,
      action,
      resourceType: 'google_drive_media',
      resourceId: String(media._id),
      metadata: {
        status: media.status,
        filename: media.filename,
        ...(media.rejectionReason ? { rejectionReason: media.rejectionReason } : {}),
      },
    })).catch(() => {});
  };
  return {
    proxy: async (req, res) => {
      try {
        if (!service) throw Object.assign(new Error('Google Drive is not configured.'), { status: 503, code: 'google_not_configured' });
        const result = await service.streamProxy(req.params.token);
        res.status(200).set('Content-Type', result.mimeType).set('X-Content-Type-Options', 'nosniff').set('Cache-Control', 'private, max-age=300, must-revalidate');
        if (result.size) res.set('Content-Length', String(result.size));
        result.stream.on('error', () => { if (!res.headersSent) res.status(502).end(); else res.destroy(); });
        return result.stream.pipe(res);
      } catch (error) { return fail(res, error); }
    },
    preview: async (req, res) => {
      try {
        if (!service) throw Object.assign(new Error('Google Drive is not configured.'), { status: 503, code: 'google_not_configured' });
        requireValidMediaId(req.params.id);
        const variant = req.query?.variant === 'full' ? 'full' : 'thumbnail';
        const result = await service.streamPreview({ workspaceId: req.tenant.businessId, mediaId: req.params.id, userId: req.user._id, variant, requestId: req.id });
        res.status(200).set('Content-Type', result.mimeType).set('X-Content-Type-Options', 'nosniff').set('Cache-Control', 'private, max-age=300, must-revalidate');
        if (result.size) res.set('Content-Length', String(result.size));
        result.stream.on('error', () => { if (!res.headersSent) res.status(502).end(); else res.destroy(); });
        return result.stream.pipe(res);
      } catch (error) { return fail(res, error); }
    },
    list: async (req, res) => { try { if (!service) throw Object.assign(new Error('Google Drive is not configured.'), { status: 503, code: 'google_not_configured' }); const values = scope(req); await assertScope(values); return res.json(await service.list(values)); } catch (error) { return fail(res, error); } },
    library: async (req, res) => { try { if (!service) throw Object.assign(new Error('Google Drive is not configured.'), { status: 503, code: 'google_not_configured' }); return res.json(await service.list({ workspaceId: req.tenant.businessId })); } catch (error) { return fail(res, error); } },
    available: async (req, res) => { try { if (!service) throw Object.assign(new Error('Google Drive is not configured.'), { status: 503, code: 'google_not_configured' }); return res.json({ media: await service.listAvailable({ workspaceId: req.tenant.businessId }) }); } catch (error) { return fail(res, error); } },
    upload: async (req, res) => {
      const values = scope(req); const files = req.files || [];
      const requestId = req.id || randomUUID();
      try { if (!service) throw Object.assign(new Error('Google Drive is not configured.'), { status: 503, code: 'google_not_configured' }); if (req.tenant.role !== 'business_owner' && req.tenant.role !== 'administrator') throw Object.assign(new Error('Administrator access is required to upload media.'), { status: 403, code: 'admin_required' }); await assertScope(values); const result = await service.uploadBatch({ ...values, files, requestId }); return res.status(201).json(result); }
      catch (error) { return fail(res, error, requestId); }
      finally { await Promise.all(files.map((file) => file.path ? fs.unlink(file.path).catch(() => {}) : Promise.resolve())); }
    },
    uploadSingle: async (req, res) => {
      const file = req.file;
      const values = scope(req);
      const requestId = req.id || randomUUID();
      try {
        if (!service) throw Object.assign(new Error('Google Drive is not configured.'), { status: 503, code: 'google_not_configured' });
        if (req.tenant.role !== 'business_owner' && req.tenant.role !== 'administrator') throw Object.assign(new Error('Administrator access is required to upload media.'), { status: 403, code: 'admin_required' });
        if (!values.connectionId) throw Object.assign(new Error('A Google connection is required.'), { status: 400, code: 'connection_required' });
        const result = await service.uploadSingle({ ...values, file, requestId });
        return res.status(201).json(result);
      } catch (error) { return fail(res, error, requestId); }
      finally { if (file?.path) await fs.unlink(file.path).catch(() => {}); }
    },
    pending: async (req, res) => { try { if (!service) throw Object.assign(new Error('Google Drive is not configured.'), { status: 503, code: 'google_not_configured' }); return res.json({ media: await service.listPending({ workspaceId: req.tenant.businessId }) }); } catch (error) { return fail(res, error); } },
    approve: async (req, res) => {
      try {
        if (!service) throw Object.assign(new Error('Google Drive is not configured.'), { status: 503, code: 'google_not_configured' });
        requireReviewAccess(req);
        requireValidMediaId(req.params.id);
        const media = await service.approve({ workspaceId: req.tenant.businessId, mediaId: req.params.id, userId: req.user._id });
        auditReview(media, req, 'google_drive_media.approved');
        return res.json({ media });
      } catch (error) { return fail(res, error); }
    },
    reject: async (req, res) => {
      try {
        if (!service) throw Object.assign(new Error('Google Drive is not configured.'), { status: 503, code: 'google_not_configured' });
        requireReviewAccess(req);
        requireValidMediaId(req.params.id);
        if (req.body?.reason !== undefined && typeof req.body.reason !== 'string') throw Object.assign(new Error('The rejection reason must be text.'), { status: 400, code: 'invalid_rejection_reason' });
        const media = await service.reject({ workspaceId: req.tenant.businessId, mediaId: req.params.id, userId: req.user._id, reason: req.body?.reason });
        auditReview(media, req, 'google_drive_media.rejected');
        return res.json({ media });
      } catch (error) { return fail(res, error); }
    },
  };
}
