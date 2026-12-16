import { createHmac, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { google } from 'googleapis';
import MediaAsset from '../models/MediaAsset.js';
import GoogleConnection from '../models/GoogleConnection.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const FOLDER_NAME = 'TechnovaHub Business Post Media';
const MAX_BYTES = 5 * 1024 * 1024;
const scopeId = (value) => String(value || '').split('/').filter(Boolean).at(-1) || '';

const responseData = (response) => response?.data !== undefined ? response.data : response;
const safeMessage = (error) => String(error?.message || 'Google Drive request failed')
  .replace(/bearer\s+[^\s]+/ig, 'Bearer [redacted]')
  .replace(/https?:\/\/[^\s]+/ig, '[endpoint]')
  .slice(0, 240);

function defaultDriveFactory(token) {
  const auth = new google.auth.OAuth2();
  auth.setCredentials({ access_token: token });
  return google.drive({ version: 'v3', auth });
}

function secret() {
  const value = (process.env.GOOGLE_POST_MEDIA_PROXY_SECRET || process.env.MEDIA_SIGNING_SECRET || '').trim();
  if (value.length < 32) throw Object.assign(new Error('A media proxy signing secret with at least 32 characters is required.'), { code: 'media_proxy_secret_missing', status: 503 });
  return value;
}

function origin() {
  const value = (process.env.PUBLIC_API_URL || process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\//i.test(value)) throw Object.assign(new Error('A public HTTPS API origin is required for image publishing.'), { code: 'media_proxy_origin_missing', status: 503 });
  return value;
}

function ttlSeconds() {
  const value = process.env.MEDIA_URL_TTL_SECONDS === undefined || process.env.MEDIA_URL_TTL_SECONDS === ''
    ? 365 * 24 * 60 * 60 : Number(process.env.MEDIA_URL_TTL_SECONDS);
  if (!Number.isInteger(value) || value < 300 || value > 365 * 24 * 60 * 60) throw new Error('MEDIA_URL_TTL_SECONDS must be an integer between 300 and 31536000 seconds.');
  return value;
}

export function createGoogleDriveMediaAssetService({ connectionService, assetModel = MediaAsset, connectionModel = GoogleConnection, driveFactory = defaultDriveFactory, now = () => Date.now() } = {}) {
  if (!connectionService?.withAccessToken) throw new Error('Google connection service is required.');

  async function withDrive(scope, operation, stage, raw = false) {
    const result = await connectionService.withAccessToken(scope.userId, (token) => operation(driveFactory(token)), {
      workspace: scope.workspaceId, connectionId: String(scope.connectionId), requiredScope: DRIVE_SCOPE,
    });
    if (result?.connectionStatus) throw Object.assign(new Error('Google Drive authorization is required.'), { code: result.connectionStatus === 'reauthorization_required' ? 'drive_scope_required' : 'drive_connection_unavailable', status: 409, driveStage: stage });
    if (result?.providerError) { result.providerError.driveStage = stage; throw result.providerError; }
    return raw ? result?.data : responseData(result?.data);
  }

  async function folder(scope) {
    const list = await withDrive(scope, (drive) => drive.files.list({
      q: `trashed = false and mimeType = 'application/vnd.google-apps.folder' and appProperties has { key = 'technovahubWorkspace' and value = '${String(scope.workspaceId)}' }`,
      spaces: 'drive', fields: 'files(id,name,appProperties)', pageSize: 1,
    }), 'folder_lookup');
    if (list?.files?.[0]?.id) return list.files[0].id;
    const created = await withDrive(scope, (drive) => drive.files.create({
      requestBody: { name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder', appProperties: { technovahubWorkspace: String(scope.workspaceId) } },
      fields: 'id',
    }), 'folder_create');
    if (!created?.id) throw Object.assign(new Error('Google Drive did not return a folder ID.'), { code: 'drive_folder_missing', status: 502 });
    return created.id;
  }

  function tokenFor(asset) {
    const exp = Math.floor(now() / 1000) + ttlSeconds();
    const payload = Buffer.from(JSON.stringify({ assetId: String(asset._id), workspace: String(asset.workspace), fileId: String(asset.driveFileId), exp })).toString('base64url');
    const signature = createHmac('sha256', secret()).update(payload).digest('base64url');
    return `${origin()}/api/media/file/${payload}.${signature}`;
  }

  function verifyToken(token) {
    const [payload, signature] = String(token || '').split('.');
    if (!payload || !signature || !/^[A-Za-z0-9_-]+$/.test(payload) || !/^[A-Za-z0-9_-]+$/.test(signature)) return null;
    const expected = createHmac('sha256', secret()).update(payload).digest();
    let actual; try { actual = Buffer.from(signature, 'base64url'); } catch { return null; }
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
    let value; try { value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
    return value?.assetId && value?.workspace && value?.fileId && Number.isSafeInteger(value.exp) && value.exp > Math.floor(now() / 1000) ? value : null;
  }

  async function upload({ workspaceId, connectionId, accountId: rawAccountId, locationId: rawLocationId, userId, buffer, filename, mimeType, size, width, height }) {
    const accountId = scopeId(rawAccountId); const locationId = scopeId(rawLocationId);
    if (!Buffer.isBuffer(buffer) || buffer.length > MAX_BYTES) throw Object.assign(new Error('Image is too large.'), { code: 'media_file_too_large', status: 400 });
    const linked = await GoogleLocationLink.findOne({ workspace: workspaceId, googleConnection: connectionId, accountResource: `accounts/${accountId}`, locationResource: `accounts/${accountId}/locations/${locationId}`, status: 'linked' }).select('_id').lean();
    const connection = await connectionModel.findOne({ _id: connectionId, workspace: workspaceId }).select('_id').lean();
    if (!linked || !connection) throw Object.assign(new Error('The selected Google location is not linked to this workspace connection.'), { code: 'location_not_linked', status: 403 });
    const folderId = await folder({ workspaceId, connectionId, userId });
    let file;
    try {
      file = await withDrive({ workspaceId, connectionId, userId }, (drive) => drive.files.create({
        requestBody: { name: filename, parents: [folderId], mimeType, appProperties: { technovahubWorkspace: String(workspaceId) } },
        media: { mimeType, body: Readable.from(buffer) }, fields: 'id,name,mimeType,size',
      }), 'file_upload');
      if (!file?.id) throw Object.assign(new Error('Google Drive did not return a file ID.'), { code: 'drive_file_missing', status: 502 });
      const asset = await assetModel.create({ workspace: workspaceId, googleConnection: connectionId, folderId, driveFileId: file.id, objectKey: `drive:${file.id}`, uploadedBy: userId, originalFilename: filename, mimeType, size, width, height, status: 'ready' });
      const url = tokenFor(asset); await assetModel.updateOne?.({ _id: asset._id }, { $set: { publicUrl: url } });
      return { ...asset.toObject?.() ?? asset, publicUrl: url, url };
    } catch (error) {
      if (file?.id) await withDrive({ workspaceId, connectionId, userId }, (drive) => drive.files.delete({ fileId: file.id }), 'orphan_cleanup').catch(() => {});
      error.safeMessage = safeMessage(error);
      throw error;
    }
  }

  async function list({ workspaceId }) {
    const rows = await assetModel.find({ workspace: workspaceId, status: 'ready' }).sort('-createdAt').lean();
    return { media: rows.map((asset) => ({ ...asset, url: tokenFor(asset) })) };
  }

  async function stream(token) {
    const value = verifyToken(token);
    if (!value) throw Object.assign(new Error('Invalid or expired media URL.'), { code: 'media_url_invalid', status: 404 });
    const asset = await assetModel.findOne({ _id: value.assetId, workspace: value.workspace, driveFileId: value.fileId, status: 'ready' }).lean();
    if (!asset) throw Object.assign(new Error('Media is no longer available.'), { code: 'media_not_found', status: 404 });
    const connection = await connectionModel.findOne({ _id: asset.googleConnection, workspace: asset.workspace }).select('user').lean();
    if (!connection) throw Object.assign(new Error('Media connection is unavailable.'), { code: 'media_connection_unavailable', status: 404 });
    const response = await withDrive({ workspaceId: asset.workspace, connectionId: asset.googleConnection, userId: connection.user }, (drive) => drive.files.get({ fileId: asset.driveFileId, alt: 'media' }, { responseType: 'stream' }), 'file_download', true);
    const streamValue = response?.data && typeof response.data.pipe === 'function' ? response.data : response;
    if (!streamValue || typeof streamValue.pipe !== 'function') throw Object.assign(new Error('Google Drive did not return an image stream.'), { code: 'media_stream_invalid', status: 502 });
    return { stream: streamValue, mimeType: asset.mimeType, size: response?.headers?.['content-length'] || response?.headers?.get?.('content-length') };
  }

  async function remove({ id, workspaceId, userId }) {
    const asset = await assetModel.findOne({ _id: id, workspace: workspaceId, status: 'ready' }).lean();
    if (!asset) return false;
    await withDrive({ workspaceId, connectionId: asset.googleConnection, userId }, (drive) => drive.files.delete({ fileId: asset.driveFileId }), 'file_delete');
    await assetModel.updateOne({ _id: asset._id, workspace: workspaceId }, { $set: { status: 'deleted' } });
    return true;
  }

  return { upload, list, stream, remove, verifyToken, tokenFor };
}
