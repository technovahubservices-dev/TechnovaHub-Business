import fs from 'node:fs/promises';
import GoogleConnection from '../models/GoogleConnection.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import { createGoogleDriveMediaService } from '../services/googleDriveMediaService.js';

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

export function createGoogleDriveMediaController({ connectionService }) {
  const service = connectionService ? createGoogleDriveMediaService({ connectionService }) : null;
  const fail = (res, error) => {
    const safeCodes = new Set(['drive_proxy_token_invalid', 'drive_proxy_media_unavailable', 'drive_proxy_stream_invalid', 'location_not_linked']);
    const message = safeCodes.has(error?.code) ? error.message : error?.code === 'drive_scope_required' ? 'Reconnect Google to grant Google Drive access.' : 'Google Drive media request failed.';
    return res.status(error.status || 502).json({ error: message, code: error.code || 'drive_media_failed' });
  };
  return {
    proxy: async (req, res) => {
      try {
        if (!service) throw Object.assign(new Error('Google Drive is not configured.'), { status: 503, code: 'google_not_configured' });
        const result = await service.streamProxy(req.params.token);
        res.status(200).set('Content-Type', result.mimeType).set('Cache-Control', 'private, max-age=300');
        if (result.size) res.set('Content-Length', String(result.size));
        result.stream.on('error', () => { if (!res.headersSent) res.status(502).end(); else res.destroy(); });
        return result.stream.pipe(res);
      } catch (error) { return fail(res, error); }
    },
    list: async (req, res) => { try { if (!service) throw Object.assign(new Error('Google Drive is not configured.'), { status: 503, code: 'google_not_configured' }); const values = scope(req); await assertScope(values); return res.json(await service.list(values)); } catch (error) { return fail(res, error); } },
    upload: async (req, res) => {
      const values = scope(req); const files = req.files || [];
      try { if (!service) throw Object.assign(new Error('Google Drive is not configured.'), { status: 503, code: 'google_not_configured' }); if (req.tenant.role !== 'business_owner' && req.tenant.role !== 'administrator') throw Object.assign(new Error('Administrator access is required to upload media.'), { status: 403, code: 'admin_required' }); await assertScope(values); const result = await service.uploadBatch({ ...values, files }); return res.status(201).json(result); }
      catch (error) { return fail(res, error); }
      finally { await Promise.all(files.map((file) => file.path ? fs.unlink(file.path).catch(() => {}) : Promise.resolve())); }
    },
  };
}
