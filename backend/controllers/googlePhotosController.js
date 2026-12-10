import sharp from 'sharp';
import { hasLinkedGoogleLocation } from '../middleware/tenantMiddleware.js';
import { isGoogleId, pagination, sendConnectionError } from './googleDirectoryController.js';
import { googlePhotosClient } from '../services/googlePhotosClient.js';
import mongoose from 'mongoose';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import { ConnectionResolutionError, resolveWorkspaceConnection } from '../services/googleConnectionResolver.js';
import { inspectVideo } from '../services/googleVideoValidation.js';
import { readFile, unlink } from 'node:fs/promises';

export const categories = new Set(['COVER', 'PROFILE', 'EXTERIOR', 'INTERIOR', 'PRODUCT', 'AT_WORK', 'FOOD_AND_DRINK', 'MENU', 'ADDITIONAL', 'COMMON_AREA', 'ROOMS', 'TEAMS']);
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9_~.+=-]{1,512}$/.test(id) && !['.', '..'].includes(id);
const publicItem = (item) => ({ name: item.name, id: item.name.split('/').at(-1), googleUrl: item.googleUrl ?? null, thumbnailUrl: item.thumbnailUrl ?? null, category: item.locationAssociation?.category ?? null, mediaFormat: item.mediaFormat ?? null, dimensions: item.dimensions ?? null, createTime: item.createTime ?? null, attribution: item.attribution ?? null, description: item.description ?? null });
const matches = (item, parent, id) => item?.name === `${parent}/media/${id}`;
function providerError(res, error, mutation) {
  const status = error?.response?.status;
  uploadDiagnostic('provider_response', { providerStatus: status, mutation: Boolean(mutation), errorName: error?.name });
  if (status === 403) return res.status(403).json({ error: 'Google denied media access. Check location permissions.' });
  if (status === 429) return res.status(429).json({ error: 'Google rate limit reached. Try again later.' });
  if (status === 404) return res.status(404).json({ error: 'Google could not find this media item or location.' });
  if ([400, 412, 422].includes(status)) return res.status(422).json({ error: 'Google rejected the media request. Check the image and location.' });
  return res.status(502).json({ error: mutation ? 'Google did not confirm the change. Refresh before trying again.' : 'Google media is unavailable. Try again later.', ...(mutation ? { code: 'mutation_unconfirmed' } : {}) });
}
function uploadDiagnostic(stage, details = {}) {
  console.warn('Google media operation diagnostic', {
    stage,
    ...details,
    errorMessage: typeof details.errorMessage === 'string' ? details.errorMessage.slice(0, 160) : undefined,
  });
}
export function createGooglePhotosController(connection, client = googlePhotosClient, videoInspector = inspectVideo) {
  const handle = (operation) => async (req, res) => {
    const startedAt = Date.now();
    const stageDiagnostic = (stage, details = {}) => uploadDiagnostic(stage, { operation, elapsedMs: Date.now() - startedAt, ...details });
    const tempPath = req.file?.path;
    const cleanup = () => tempPath && unlink(tempPath).catch(() => {});
    if (tempPath) { res.once('finish', cleanup); res.once('close', cleanup); }
    const { accountId, locationId } = req.query;
    const id = req.params.mediaId;
    if (![accountId, locationId].every(isGoogleId) || (id !== undefined && !validId(id))) return res.status(400).json({ error: 'Choose a valid account, location and media item.' });
    const page = ['list', 'customers'].includes(operation) ? pagination(req.query, 200) : null;
    if (['list', 'customers'].includes(operation) && !page) return res.status(400).json({ error: 'Invalid page size or page token.' });
    const mediaFormat = req.body?.mediaFormat === 'VIDEO' ? 'VIDEO' : 'PHOTO';
    const category = mediaFormat === 'VIDEO' ? 'ADDITIONAL' : req.body?.category;
    if (['upload', 'update'].includes(operation) && (!categories.has(category) || (operation === 'update' && ['COVER', 'PROFILE'].includes(category)))) return res.status(400).json({ error: 'Choose a supported media category.' });
    let selectedConnection;
    if (req.user.activeWorkspace && mongoose.connection.readyState === 1) {
      try {
        selectedConnection = await resolveWorkspaceConnection({ userId: req.user._id, workspaceId: req.user.activeWorkspace, connectionId: req.query.connectionId });
      } catch (error) {
        if (error instanceof ConnectionResolutionError) return res.status(error.status).json({ error: error.message, code: error.code });
        throw error;
      }
      const link = await GoogleLocationLink.findOne({ workspace: req.tenant.businessId, locationResource: `accounts/${accountId}/locations/${locationId}`, status: 'linked' }).select('googleConnection').lean();
      if (!link || String(link.googleConnection) !== String(selectedConnection.connectionId)) return res.status(409).json({ error: 'The selected Google connection is not linked to this location.', code: 'connection_location_mismatch' });
    }
    if (!await hasLinkedGoogleLocation(req.tenant.businessId, req.user._id, accountId, locationId)) return res.status(409).json({ error: 'A business owner must link this Google location first.', code: 'location_not_linked' });
    if (operation === 'upload') {
      if (!req.file) return res.status(400).json({ error: 'Choose a media file.' });
      if (mediaFormat === 'VIDEO') {
        if (!['video/mp4', 'video/quicktime', 'video/webm', 'video/mpeg'].includes(req.file.mimetype) || req.file.size > 75 * 1024 * 1024) return res.status(400).json({ error: 'Choose a supported video no larger than 75 MB.' });
        stageDiagnostic('video_validation_started', { mediaFormat, bytes: req.file.size, mimeType: req.file.mimetype });
        try { await videoInspector(tempPath || req.file.buffer); } catch (error) { const message = String(error?.message ?? ''); stageDiagnostic('video_validation_failed', { mediaFormat, bytes: req.file.size, errorName: error?.name, errorCode: error?.code }); return res.status(400).json({ error: message.includes('30 seconds') || message.includes('720p') ? message : 'The video could not be validated. Upload a supported video file.' }); }
        stageDiagnostic('video_validation_completed', { mediaFormat, bytes: req.file.size });
      } else if (!['image/jpeg', 'image/png'].includes(req.file.mimetype) || req.file.size > 5 * 1024 * 1024) return res.status(400).json({ error: 'Choose a JPEG or PNG image no larger than 5 MB.' });
      if (mediaFormat === 'PHOTO') try {
        const photoBuffer = req.file.buffer ?? await readFile(req.file.path);
        const img = sharp(photoBuffer, { limitInputPixels: 40000000, failOn: 'error' });
        const metadata = await img.metadata();
        if (!['jpeg', 'png'].includes(metadata.format) || `image/${metadata.format === 'jpeg' ? 'jpeg' : 'png'}` !== req.file.mimetype) throw new Error('Invalid format');
        await img.clone().stats();
        if (!['PROFILE', 'COVER'].includes(category) && (req.file.size < 10240 || Math.min(metadata.width, metadata.height) < 250)) return res.status(400).json({ error: 'Images must be at least 10 KB and 250 pixels on the short edge.' });
      } catch { return res.status(400).json({ error: 'The image content is invalid or too large to decode.' }); }
    }
    const parent = `accounts/${accountId}/locations/${locationId}`;
    let mutation = false;
    const result = await connection.withAccessToken(req.user._id, async (token) => {
      if (page) return client.list(token, parent, page, operation === 'customers');
      if (operation === 'upload') {
        stageDiagnostic('google_start_upload_started', { mediaFormat, bytes: req.file.size, mimeType: req.file.mimetype });
        const ref = await client.start(token, parent);
        stageDiagnostic('google_start_upload_completed', { mediaFormat, bytes: req.file.size });
        const uploadInput = tempPath || req.file.buffer;
        try { stageDiagnostic('google_binary_upload_started', { mediaFormat, bytes: req.file.size, mimeType: req.file.mimetype }); await client.upload(token, ref.resourceName, uploadInput, req.file.mimetype); stageDiagnostic('google_binary_upload_completed', { mediaFormat, bytes: req.file.size }); } catch (error) { stageDiagnostic('google_binary_upload_failed', { mediaFormat, bytes: req.file.size, providerStatus: error?.response?.status, errorName: error?.name, errorCode: error?.code }); throw error; }
        mutation = true;
        stageDiagnostic('google_media_create_started', { mediaFormat, bytes: req.file.size });
        const created = await client.create(token, parent, { mediaFormat, locationAssociation: { category }, dataRef: { resourceName: ref.resourceName } });
        stageDiagnostic('google_media_create_completed', { mediaFormat, bytes: req.file.size });
        return created;
      }
      try { await client.getCustomer(token, parent, id); return { denied: true }; }
      catch (error) { if (error?.response?.status !== 404) throw error; }
      const item = await client.get(token, parent, id);
      if (!matches(item, parent, id) || item.attribution) return { denied: true };
      mutation = true;
      return operation === 'delete' ? (await client.remove(token, parent, id), {}) : client.update(token, parent, id, category);
    }, selectedConnection ? { workspace: selectedConnection.workspaceId, connectionId: selectedConnection.connectionId } : {});
    if (result.connectionStatus) return sendConnectionError(res, result.connectionStatus);
    if ('providerError' in result) return providerError(res, result.providerError, mutation);
    if (result.data?.denied) return res.status(404).json({ error: 'Business media item not found.' });
    if (page) {
      const data = result.data;
      if (!data || (data.mediaItems !== undefined && !Array.isArray(data.mediaItems))) return providerError(res, null, false);
      return res.json({ mediaItems: (data.mediaItems ?? []).filter((item) => typeof item.name === 'string' && (operation === 'customers' ? item.name.startsWith(`${parent}/media/`) : /^accounts\/[^/]+\/locations\/[^/]+\/media\/[^/]+$/.test(item.name) && item.name.startsWith(`${parent}/media/`))).map(publicItem), nextPageToken: data.nextPageToken || null, ...(Number.isInteger(data.totalMediaItemCount) ? { totalMediaItemCount: data.totalMediaItemCount } : {}) });
    }
    if (operation === 'delete') return res.status(204).end();
    if (!result.data?.name || !result.data.name.startsWith(`${parent}/media/`)) return providerError(res, null, true);
    return res.status(operation === 'upload' ? 201 : 200).json({ media: publicItem(result.data) });
  };
  return { list: handle('list'), customers: handle('customers'), upload: handle('upload'), remove: handle('delete'), update: handle('update') };
}
