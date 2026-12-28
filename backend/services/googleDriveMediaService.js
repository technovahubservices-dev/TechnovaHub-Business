import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { google } from 'googleapis';
import GoogleDriveMedia from '../models/GoogleDriveMedia.js';
import GoogleConnection from '../models/GoogleConnection.js';
import { mediaProxyExpirySeconds } from './mediaProxyPolicy.js';
import { BRANDING } from '../config/branding.js';
import sharp from 'sharp';

export const DRIVE_FOLDER_NAME = BRANDING.mediaFolderName;
export const IMAGE_BATCH_SIZE = 10;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const SUPPORTED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const REUSABLE_GENERATED_MEDIA_STATUSES = new Set(['PENDING_REVIEW', 'AVAILABLE', 'RESERVED']);

export function isReusableGeneratedMedia(media) {
  return Boolean(
    media
      && media.source === 'AI_GENERATED'
      && typeof media.driveFileId === 'string'
      && media.driveFileId.length > 0
      && media.mimeType === 'image/png'
      && REUSABLE_GENERATED_MEDIA_STATUSES.has(media.status),
  );
}
export const PROXY_TTL_MS = 365 * 24 * 60 * 60 * 1000;

const safeError = (error) => String(error?.message || 'Google Drive request failed').replace(/bearer\s+[^\s]+/ig, 'Bearer [redacted]').replace(/https?:\/\/[^\s]+/ig, '[endpoint]').slice(0, 240);
const responseData = (response) => response?.data !== undefined ? response.data : response;

export function driveProviderDiagnostics(error, stage, requestId) {
  const body = error?.response?.data;
  const provider = body?.error || body;
  const details = Array.isArray(provider?.errors) ? provider.errors : Array.isArray(body?.errors) ? body.errors : [];
  const first = details[0] || {};
  const diagnostics = {
    stage,
    httpStatus: Number.isFinite(Number(error?.response?.status ?? error?.status ?? error?.code)) ? Number(error?.response?.status ?? error?.status ?? error?.code) : undefined,
    providerReason: first.reason,
    providerMessage: String(first.message || provider?.message || error?.message || 'Google Drive request failed').replace(/bearer\s+[^\s]+/ig, 'Bearer [redacted]').replace(/https?:\/\/[^\s]+/ig, '[endpoint]').slice(0, 240),
    providerCode: provider?.status || provider?.code || error?.code,
  };
  if (requestId) diagnostics.requestId = String(requestId);
  return diagnostics;
}

function driveForToken(token) {
  const auth = new google.auth.OAuth2();
  auth.setCredentials({ access_token: token });
  return google.drive({ version: 'v3', auth });
}

const proxySecret = () => {
  const secret = (process.env.GOOGLE_POST_MEDIA_PROXY_SECRET || process.env.MEDIA_SIGNING_SECRET || '').trim();
  if (secret.length < 32) throw Object.assign(new Error('A media proxy signing secret with at least 32 characters is required.'), { code: 'drive_proxy_secret_missing', status: 503 });
  return secret;
};
const proxyOrigin = () => {
  const value = (process.env.PUBLIC_API_URL || process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\//i.test(value)) throw Object.assign(new Error('A public HTTPS API origin is required for image-based automation.'), { code: 'drive_proxy_origin_missing', status: 503 });
  return value;
};

export function createGoogleDriveMediaService({ connectionService, mediaModel = GoogleDriveMedia, connectionModel = GoogleConnection, driveFactory = driveForToken, now = () => Date.now() } = {}) {
  if (!connectionService?.withAccessToken) throw new Error('Google connection service is required.');

  async function withDrive({ userId, workspaceId, connectionId }, operation, stage = 'drive_request', requestId) {
    const result = await connectionService.withAccessToken(userId, (token) => operation(driveFactory(token)), { workspace: workspaceId, connectionId: String(connectionId), requiredScope: 'https://www.googleapis.com/auth/drive.file' });
    if (result?.connectionStatus) throw Object.assign(new Error('Google Drive authorization is required. Reconnect Google to grant Drive access.'), { code: 'drive_scope_required', status: 409 });
    if (result?.providerError) {
      result.providerError.driveStage = stage;
      if (requestId) result.providerError.driveRequestId = String(requestId);
      throw result.providerError;
    }
    return result?.data;
  }

  async function ensureFolder(scope, requestId) {
    const workspaceId = String(scope.workspaceId);
    const found = responseData(await withDrive(scope, (drive) => drive.files.list({
      q: `trashed = false and mimeType = 'application/vnd.google-apps.folder' and appProperties has { key = 'technovahubWorkspace' and value = '${workspaceId}' }`,
      spaces: 'drive', fields: 'files(id,name,appProperties)', pageSize: 1,
    }), 'folder_lookup', requestId));
    if (found?.files?.[0]?.id) return found.files[0].id;
    const created = responseData(await withDrive(scope, (drive) => drive.files.create({
      requestBody: { name: DRIVE_FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder', appProperties: { technovahubWorkspace: workspaceId } },
      fields: 'id',
    }), 'folder_create', requestId));
    if (!created?.id) throw new Error('Google Drive did not return a folder ID.');
    return created.id;
  }

  async function uploadBatch({ files, requestId, ...scope }) {
    if (!Array.isArray(files) || files.length < IMAGE_BATCH_SIZE) throw Object.assign(new Error(`Upload at least ${IMAGE_BATCH_SIZE} images for a new batch.`), { code: 'media_batch_minimum', status: 400 });
    if (files.length > 50) throw Object.assign(new Error('A media batch cannot contain more than 50 images.'), { code: 'media_batch_too_large', status: 400 });
    for (const file of files) {
      if (!SUPPORTED_IMAGE_TYPES.has(file.mimetype) || Number(file.size) > MAX_IMAGE_BYTES) throw Object.assign(new Error('Only JPEG, PNG or WebP images up to 10 MB are supported.'), { code: 'media_file_invalid', status: 400 });
    }
    const folderId = await ensureFolder(scope, requestId);
    const batchId = randomUUID();
    const uploaded = [];
    try {
      for (const file of files) {
        const created = responseData(await withDrive(scope, (drive) => drive.files.create({
          requestBody: { name: file.originalname, parents: [folderId], mimeType: file.mimetype },
          media: { mimeType: file.mimetype, body: createReadStream(file.path) },
          fields: 'id,name,mimeType',
        }), 'file_upload', requestId));
        if (!created?.id) throw new Error('Google Drive did not return a file ID.');
        uploaded.push(await mediaModel.create({ workspace: scope.workspaceId, googleConnection: scope.connectionId, folderId, driveFileId: created.id, filename: file.originalname, mimeType: file.mimetype, batchId }));
      }
      return { batchId, folderId, media: uploaded.map((item) => item.toObject?.() ?? item) };
    } catch (error) {
      console.error('Google Drive media batch failed', { ...driveProviderDiagnostics(error, error?.driveStage || 'upload', requestId || error?.driveRequestId), batchId, uploaded: uploaded.length, error: safeError(error) });
      // Uploaded files are intentionally not silently deleted: an operator can reconcile
      // orphaned Drive files without destroying a user's media. Database rows are retained.
      throw error;
    }
  }

  async function assertConnectionScope(scope) {
    const connection = await connectionModel.findOne({ _id: scope.connectionId, workspace: scope.workspaceId, user: scope.userId }).select('_id').lean();
    if (!connection) throw Object.assign(new Error('The Google Drive connection is not owned by this workspace user.'), { code: 'drive_connection_not_owned', status: 403 });
  }

  async function validateSingleImage(file) {
    if (!file || !SUPPORTED_IMAGE_TYPES.has(file.mimetype) || Number(file.size) > MAX_IMAGE_BYTES) {
      throw Object.assign(new Error('Only JPEG, PNG or WebP images up to 10 MB are supported.'), { code: 'media_file_invalid', status: 400 });
    }
    const metadata = await sharp(file.path || file.buffer).metadata().catch(() => null);
    const formatMime = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[metadata?.format];
    if (!formatMime || formatMime !== file.mimetype) {
      throw Object.assign(new Error('The uploaded file is not a valid JPEG, PNG or WebP image.'), { code: 'media_file_invalid', status: 400 });
    }
  }

  async function uploadFile({ file, requestId, source = 'GMBOT', generationKey, generationMetadata, ...scope }) {
    await validateSingleImage(file);
    await assertConnectionScope(scope);
    const folderId = await ensureFolder(scope, requestId);
    const filename = String(file.originalname || 'gmbot-promotion').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 255) || 'gmbot-promotion';
    const created = responseData(await withDrive(scope, (drive) => drive.files.create({
      requestBody: { name: filename, parents: [folderId], mimeType: file.mimetype },
      media: { mimeType: file.mimetype, body: file.path ? createReadStream(file.path) : Readable.from(file.buffer) },
      fields: 'id,name,mimeType',
    }), 'file_upload', requestId));
    if (!created?.id) throw new Error('Google Drive did not return a file ID.');
    const media = await mediaModel.create({
      workspace: scope.workspaceId,
      googleConnection: scope.connectionId,
      folderId,
      driveFileId: created.id,
      filename,
      mimeType: file.mimetype,
      batchId: `gmbot-${randomUUID()}`,
      status: 'PENDING_REVIEW',
      source,
      ...(generationKey ? { generationKey } : {}),
      ...(generationMetadata ? { generationMetadata } : {}),
    });
    return { media: media.toObject?.() ?? media, reviewStatus: 'PENDING_REVIEW' };
  }

  async function uploadSingle(input) {
    return uploadFile(input);
  }

  async function uploadGeneratedImage({ buffer, filename = 'technovahub-ai-promotion.png', generationKey, generationMetadata, requestId, ...scope }) {
    if (!generationKey) throw Object.assign(new Error('An AI generation key is required.'), { code: 'media_generation_key_required', status: 400 });
    const existing = await mediaModel.findOne({ workspace: scope.workspaceId, generationKey }).lean();
    if (existing) {
      if (!isReusableGeneratedMedia(existing)) throw Object.assign(new Error('An existing generated media record is incomplete or unavailable for reuse.'), { code: 'media_generation_existing_invalid', status: 409 });
      return { media: existing, reviewStatus: existing.status, deduplicated: true };
    }
    const file = { buffer, size: Buffer.isBuffer(buffer) ? buffer.length : 0, mimetype: 'image/png', originalname: filename };
    try {
      return await uploadFile({ ...scope, file, requestId, source: 'AI_GENERATED', generationKey, generationMetadata });
    } catch (error) {
      if (error?.code !== 11000) throw error;
      const duplicate = await mediaModel.findOne({ workspace: scope.workspaceId, generationKey }).lean();
      if (duplicate) {
        if (!isReusableGeneratedMedia(duplicate)) throw Object.assign(new Error('An existing generated media record is incomplete or unavailable for reuse.'), { code: 'media_generation_existing_invalid', status: 409 });
        return { media: duplicate, reviewStatus: duplicate.status, deduplicated: true };
      }
      throw error;
    }
  }

  async function list({ workspaceId }) {
    const rows = await mediaModel.find({ workspace: workspaceId }).sort({ uploadedAt: 1 }).lean();
    const available = rows.filter((row) => row.status === 'AVAILABLE').length;
    return { media: rows, counts: { total: rows.length, available, pendingReview: rows.filter((row) => row.status === 'PENDING_REVIEW').length, rejected: rows.filter((row) => row.status === 'REJECTED').length, reserved: rows.filter((row) => row.status === 'RESERVED').length, consumed: rows.filter((row) => ['CONSUMED', 'DELETION_FAILED'].includes(row.status)).length } };
  }

  async function listPending({ workspaceId }) {
    return mediaModel.find({ workspace: workspaceId, status: 'PENDING_REVIEW' }).sort({ uploadedAt: 1 }).lean();
  }

  async function listAvailable({ workspaceId }) {
    return mediaModel.find({ workspace: workspaceId, status: 'AVAILABLE' }).sort({ uploadedAt: 1 }).lean();
  }

  async function approve({ workspaceId, mediaId, userId }) {
    const media = await mediaModel.findOneAndUpdate({ _id: mediaId, workspace: workspaceId, status: 'PENDING_REVIEW' }, { $set: { status: 'AVAILABLE', reviewedBy: userId, reviewedAt: new Date(now()) }, $unset: { rejectionReason: 1 } }, { new: true }).lean();
    if (!media) throw Object.assign(new Error('Only pending review media can be approved.'), { code: 'media_review_conflict', status: 409 });
    return media;
  }

  async function reject({ workspaceId, mediaId, userId, reason = '' }) {
    const media = await mediaModel.findOneAndUpdate({ _id: mediaId, workspace: workspaceId, status: 'PENDING_REVIEW' }, { $set: { status: 'REJECTED', reviewedBy: userId, reviewedAt: new Date(now()), rejectionReason: String(reason).trim().slice(0, 500) } }, { new: true }).lean();
    if (!media) throw Object.assign(new Error('Only pending review media can be rejected.'), { code: 'media_review_conflict', status: 409 });
    return media;
  }

  async function download({ driveFileId, ...scope }) {
    if (!driveFileId) throw Object.assign(new Error('Drive file ID is required.'), { code: 'drive_file_required', status: 400 });
    return withDrive(scope, (drive) => drive.files.get({ fileId: driveFileId, alt: 'media' }, { responseType: 'stream' }));
  }

  function signProxyToken(media) {
    const expiresAt = mediaProxyExpirySeconds({ nowMs: now(), scheduledAt: media.scheduledAt }) * 1000;
    const payload = Buffer.from(JSON.stringify({ workspace: String(media.workspace), fileId: String(media.driveFileId), publicationId: String(media.publicationId), reservationToken: String(media.reservationToken), exp: Math.floor(expiresAt / 1000) })).toString('base64url');
    const signature = createHmac('sha256', proxySecret()).update(payload).digest('base64url');
    return `${payload}.${signature}`;
  }

  function verifyProxyToken(token) {
    const [payload, signature] = String(token || '').split('.');
    if (!payload || !signature || !/^[A-Za-z0-9_-]+$/.test(payload) || !/^[A-Za-z0-9_-]+$/.test(signature)) return null;
    const expected = createHmac('sha256', proxySecret()).update(payload).digest();
    let actual; try { actual = Buffer.from(signature, 'base64url'); } catch { return null; }
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
    let value; try { value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
    if (!value?.workspace || !value.fileId || !value.publicationId || !value.reservationToken || !Number.isSafeInteger(value.exp) || value.exp <= Math.floor(now() / 1000)) return null;
    return value;
  }

  async function streamProxy(token) {
    const value = verifyProxyToken(token);
    if (!value) throw Object.assign(new Error('Invalid or expired media token.'), { code: 'drive_proxy_token_invalid', status: 404 });
    const media = await mediaModel.findOne({ workspace: value.workspace, driveFileId: value.fileId, publicationId: value.publicationId, reservationToken: value.reservationToken, status: 'RESERVED' }).lean();
    if (!media) throw Object.assign(new Error('Media is no longer available.'), { code: 'drive_proxy_media_unavailable', status: 404 });
    const connection = await connectionModel.findOne({ _id: media.googleConnection, workspace: media.workspace }).select('user').lean();
    if (!connection) throw Object.assign(new Error('Media connection is unavailable.'), { code: 'drive_proxy_media_unavailable', status: 404 });
    const response = await download({ driveFileId: media.driveFileId, userId: connection.user, workspaceId: media.workspace, connectionId: media.googleConnection });
    const stream = response?.data && typeof response.data.pipe === 'function' ? response.data : response;
    if (!stream || typeof stream.pipe !== 'function') throw Object.assign(new Error('Drive did not return an image stream.'), { code: 'drive_proxy_stream_invalid', status: 502 });
    return { stream, mimeType: media.mimeType, size: response?.headers?.['content-length'] || response?.headers?.get?.('content-length') };
  }

  async function streamPreview({ workspaceId, mediaId }) {
    const media = await mediaModel.findOne({ _id: mediaId, workspace: workspaceId }).lean();
    if (!media) throw Object.assign(new Error('Media was not found in this workspace.'), { code: 'media_not_found', status: 404 });
    const connection = await connectionModel.findOne({ _id: media.googleConnection, workspace: workspaceId }).select('user').lean();
    if (!connection) throw Object.assign(new Error('Media connection is unavailable.'), { code: 'media_connection_unavailable', status: 404 });
    const response = await download({ driveFileId: media.driveFileId, userId: connection.user, workspaceId, connectionId: media.googleConnection });
    const stream = response?.data && typeof response.data.pipe === 'function' ? response.data : response;
    if (!stream || typeof stream.pipe !== 'function') throw Object.assign(new Error('Drive did not return an image stream.'), { code: 'drive_preview_stream_invalid', status: 502 });
    return { stream, mimeType: media.mimeType, size: response?.headers?.['content-length'] || response?.headers?.get?.('content-length') };
  }

  async function reserve({ workspaceId, publicationId, mediaId, now = new Date() }) {
    const existingFilter = { workspace: workspaceId, publicationId, status: 'RESERVED', ...(mediaId ? { _id: mediaId } : {}) };
    const existing = await mediaModel.findOneAndUpdate(existingFilter, { $set: { reservedAt: now } }, { new: true }).lean();
    if (existing) return existing;
    const reservationToken = `${String(publicationId)}:${randomUUID()}`;
    const availableFilter = { workspace: workspaceId, status: 'AVAILABLE', ...(mediaId ? { _id: mediaId } : {}) };
    return mediaModel.findOneAndUpdate(availableFilter, { $set: { status: 'RESERVED', publicationId, reservationToken, reservedAt: now } }, { sort: { uploadedAt: 1 }, new: true }).lean();
  }

  async function release({ workspaceId, publicationId }) {
    return mediaModel.updateOne({ workspace: workspaceId, publicationId, status: 'RESERVED' }, { $set: { status: 'AVAILABLE' }, $unset: { publicationId: 1, reservationToken: 1, reservedAt: 1 } });
  }

  async function consume({ workspaceId, publicationId, now = new Date(), driveScope }) {
    const media = await mediaModel.findOneAndUpdate({ workspace: workspaceId, publicationId, status: 'RESERVED' }, { $set: { status: 'CONSUMED', publishedAt: now } }, { new: true }).lean();
    if (!media) return null;
    try {
      await withDrive(driveScope, (drive) => drive.files.delete({ fileId: media.driveFileId }));
      await mediaModel.updateOne({ _id: media._id }, { $set: { deletedAt: now } });
    } catch (error) {
      await mediaModel.updateOne({ _id: media._id }, { $set: { status: 'DELETION_FAILED', deletionError: safeError(error) } });
      console.error('Google Drive media deletion failed', { stage: 'delete', mediaId: String(media._id), error: safeError(error) });
    }
    return media;
  }

  function publishSource(media) {
    return `${proxyOrigin()}/api/google-post-media/proxy/${signProxyToken(media)}`;
  }

  return { ensureFolder, uploadBatch, uploadSingle, uploadGeneratedImage, list, listPending, listAvailable, approve, reject, download, streamProxy, streamPreview, publishSource, verifyProxyToken, reserve, release, consume };
}
