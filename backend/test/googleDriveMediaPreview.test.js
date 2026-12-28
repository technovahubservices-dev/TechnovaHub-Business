import assert from 'node:assert/strict';
import test from 'node:test';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import { createGoogleDriveMediaService, isAllowedDriveThumbnailUrl, MAX_IMAGE_BYTES, normalizeImageMimeType } from '../services/googleDriveMediaService.js';

const imageBytes = await sharp({ create: { width: 1, height: 1, channels: 3, background: { r: 255, g: 0, b: 0 } } }).jpeg().toBuffer();
const pngBytes = await sharp({ create: { width: 1, height: 1, channels: 3, background: { r: 0, g: 255, b: 0 } } }).png().toBuffer();
const webpBytes = await sharp({ create: { width: 1, height: 1, channels: 3, background: { r: 0, g: 0, b: 255 } } }).webp().toBuffer();

function query(value) {
  return { lean: async () => value };
}

function previewHarness({ media, connection, metadata, metadataError, image = imageBytes, imageHeaders = { 'content-length': String(image.length) }, resolveConnection = connection } = {}) {
  const calls = [];
  const drive = {
    files: {
      get: async (params) => {
        calls.push(params);
        if (params.fields) {
          if (metadataError) throw metadataError;
          return { data: metadata };
        }
        return { data: Readable.from(image), headers: imageHeaders };
      },
    },
  };
  const connectionService = {
    resolve: async () => resolveConnection,
    withAccessToken: async (_user, operation) => ({ data: await operation('access-token-for-tests') }),
  };
  const service = createGoogleDriveMediaService({
    connectionService,
    driveFactory: () => drive,
    mediaModel: { findOne: () => query(media) },
    connectionModel: { findOne: () => ({ select: () => query(connection) }) },
  });
  return { service, calls };
}

async function streamText(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString();
}

test('legacy WhatsApp JPG records preview through the authenticated Drive connection fallback', async () => {
  const media = { _id: 'media-whatsapp-jpg', workspace: 'workspace-1', googleConnection: 'connection-legacy', driveFileId: 'drive-jpg', filename: 'WhatsApp Image 2026-11-26 at 10.20.30.jpg', mimeType: 'image/jpg' };
  const { service, calls } = previewHarness({
    media,
    connection: { _id: 'connection-legacy', user: 'user-1' },
    metadata: { id: 'drive-jpg', name: media.filename, mimeType: 'image/jpeg', size: String(imageBytes.length), trashed: false },
  });
  const result = await service.streamPreview({ workspaceId: 'workspace-1', mediaId: media._id, userId: 'user-1' });
  assert.equal(result.mimeType, 'image/jpeg');
  assert.equal(await streamText(result.stream), imageBytes.toString());
  assert.equal(calls.length, 2);
  assert.equal(calls[1].alt, 'media');
});

test('existing PNG and newly generated PNG records use the same preview retrieval path', async () => {
  for (const [source, filename] of [['GMBOT', 'WhatsApp Image 2026-11-26.png'], ['AI_GENERATED', 'technovahub-ai-promotion.png']]) {
    const media = { _id: `media-${source}`, workspace: 'workspace-1', googleConnection: 'connection-1', driveFileId: `drive-${source}`, filename, mimeType: 'image/png', source };
    const { service } = previewHarness({
      media,
      connection: { _id: 'connection-1', user: 'user-1', workspace: 'workspace-1' },
        image: pngBytes,
        metadata: { id: media.driveFileId, name: filename, mimeType: 'image/png', size: String(pngBytes.length), trashed: false },
    });
    const result = await service.streamPreview({ workspaceId: 'workspace-1', mediaId: media._id, userId: 'user-1' });
    assert.equal(result.mimeType, 'image/png');
    assert.equal(await streamText(result.stream), pngBytes.toString());
  }
});

test('a missing Drive thumbnail safely falls back to the authenticated original file', async () => {
  const media = { _id: 'media-no-thumbnail', workspace: 'workspace-1', googleConnection: 'connection-1', driveFileId: 'drive-no-thumbnail', filename: 'photo.jpeg', mimeType: 'image/jpeg' };
  const { service, calls } = previewHarness({
    media,
    connection: { _id: 'connection-1', user: 'user-1', workspace: 'workspace-1' },
    metadata: { id: media.driveFileId, name: media.filename, mimeType: 'image/jpeg', size: String(imageBytes.length), trashed: false },
  });
  const result = await service.streamPreview({ workspaceId: 'workspace-1', mediaId: media._id, userId: 'user-1', variant: 'thumbnail' });
  assert.equal(result.source, 'file');
  assert.equal(calls.length, 2);
  assert.equal(await streamText(result.stream), imageBytes.toString());
});

test('valid JPEG, PNG and WebP bytes determine the returned preview MIME type', async () => {
  for (const [bytes, mimeType] of [[imageBytes, 'image/jpeg'], [pngBytes, 'image/png'], [webpBytes, 'image/webp']]) {
    const media = { _id: `media-${mimeType}`, workspace: 'workspace-1', googleConnection: 'connection-1', driveFileId: `drive-${mimeType}`, filename: `photo.${mimeType.slice(6)}`, mimeType: 'image/png' };
    const { service } = previewHarness({
      media,
      image: bytes,
      metadata: { id: media.driveFileId, name: media.filename, mimeType, trashed: false },
      imageHeaders: {},
      connection: { _id: 'connection-1', user: 'user-1', workspace: 'workspace-1' },
    });
    const result = await service.streamPreview({ workspaceId: 'workspace-1', mediaId: media._id, userId: 'user-1', variant: 'full' });
    assert.equal(result.mimeType, mimeType);
    assert.equal(await streamText(result.stream), bytes.toString());
  }
});

test('filename and application/octet-stream cannot make invalid bytes an image', async () => {
  const media = { _id: 'media-misleading', workspace: 'workspace-1', googleConnection: 'connection-1', driveFileId: 'drive-misleading', filename: 'WhatsApp Image 2026-11-26.jpg', mimeType: 'image/jpeg' };
  const { service } = previewHarness({
    media,
    image: Buffer.from('not-an-image'),
    metadata: { id: media.driveFileId, name: media.filename, mimeType: 'application/octet-stream', trashed: false },
    imageHeaders: {},
    connection: { _id: 'connection-1', user: 'user-1', workspace: 'workspace-1' },
  });
  await assert.rejects(() => service.streamPreview({ workspaceId: 'workspace-1', mediaId: media._id, userId: 'user-1', variant: 'full' }), { code: 'drive_file_invalid' });
});

test('oversized streams are rejected without a Drive metadata size', async () => {
  const media = { _id: 'media-oversized', workspace: 'workspace-1', googleConnection: 'connection-1', driveFileId: 'drive-oversized', filename: 'photo.jpg', mimeType: 'image/jpeg' };
  const { service } = previewHarness({
    media,
    image: Buffer.alloc(MAX_IMAGE_BYTES + 1, 1),
    metadata: { id: media.driveFileId, name: media.filename, mimeType: 'image/jpeg', trashed: false },
    imageHeaders: {},
    connection: { _id: 'connection-1', user: 'user-1', workspace: 'workspace-1' },
  });
  await assert.rejects(() => service.streamPreview({ workspaceId: 'workspace-1', mediaId: media._id, userId: 'user-1', variant: 'full' }), { code: 'drive_file_too_large' });
});

test('an expired or failed Drive thumbnail falls back without exposing the access token', async (t) => {
  const media = { _id: 'media-expired-thumbnail', workspace: 'workspace-1', googleConnection: 'connection-1', driveFileId: 'drive-expired-thumbnail', filename: 'photo.jpg', mimeType: 'image/jpeg' };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 404 });
  t.after(() => { globalThis.fetch = originalFetch; });
  const { service } = previewHarness({
    media,
    connection: { _id: 'connection-1', user: 'user-1', workspace: 'workspace-1' },
    metadata: { id: media.driveFileId, name: media.filename, mimeType: 'image/jpeg', size: String(imageBytes.length), thumbnailLink: 'https://lh3.googleusercontent.com/thumbnail-for-test', trashed: false },
  });
  const result = await service.streamPreview({ workspaceId: 'workspace-1', mediaId: media._id, userId: 'user-1', variant: 'thumbnail', requestId: 'preview-request-1' });
  assert.equal(result.source, 'file');
  assert.equal(await streamText(result.stream), imageBytes.toString());
});

test('invalid thumbnail bytes fall back to the authenticated original file', async (t) => {
  const media = { _id: 'media-invalid-thumbnail', workspace: 'workspace-1', googleConnection: 'connection-1', driveFileId: 'drive-invalid-thumbnail', filename: 'photo.jpg', mimeType: 'image/jpeg' };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(Buffer.from('not-an-image'), { status: 200, headers: { 'content-type': 'image/jpeg' } });
  t.after(() => { globalThis.fetch = originalFetch; });
  const { service } = previewHarness({
    media,
    connection: { _id: 'connection-1', user: 'user-1', workspace: 'workspace-1' },
    metadata: { id: media.driveFileId, name: media.filename, mimeType: 'image/jpeg', thumbnailLink: 'https://lh3.googleusercontent.com/thumbnail-for-test', trashed: false },
  });
  const result = await service.streamPreview({ workspaceId: 'workspace-1', mediaId: media._id, userId: 'user-1', variant: 'thumbnail' });
  assert.equal(result.source, 'file');
  assert.equal(result.mimeType, 'image/jpeg');
});

test('thumbnail hosts are exact HTTPS allowlist entries and reject credentials or custom ports', () => {
  assert.equal(isAllowedDriveThumbnailUrl('https://lh3.googleusercontent.com/thumbnail'), true);
  assert.equal(isAllowedDriveThumbnailUrl('https://drive.google.com/thumbnail?id=file-1'), true);
  assert.equal(isAllowedDriveThumbnailUrl('http://lh3.googleusercontent.com/thumbnail'), false);
  assert.equal(isAllowedDriveThumbnailUrl('https://evil.lh3.googleusercontent.com/thumbnail'), false);
  assert.equal(isAllowedDriveThumbnailUrl('https://lh3.googleusercontent.com.evil.test/thumbnail'), false);
  assert.equal(isAllowedDriveThumbnailUrl('https://lh3.googleusercontent.com:8443/thumbnail'), false);
  assert.equal(isAllowedDriveThumbnailUrl('https://user:password@lh3.googleusercontent.com/thumbnail'), false);
  assert.equal(isAllowedDriveThumbnailUrl('https://drive.googleapis.com/thumbnail'), false);
});

test('thumbnail redirects are manual and never followed with a bearer token', async (t) => {
  const media = { _id: 'media-redirect-thumbnail', workspace: 'workspace-1', googleConnection: 'connection-1', driveFileId: 'drive-redirect-thumbnail', filename: 'photo.jpg', mimeType: 'image/jpeg' };
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return new Response(null, { status: 302, headers: { location: 'https://evil.example.test/collect' } });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const { service } = previewHarness({
    media,
    connection: { _id: 'connection-1', user: 'user-1', workspace: 'workspace-1' },
    metadata: { id: media.driveFileId, name: media.filename, mimeType: 'image/jpeg', thumbnailLink: 'https://lh3.googleusercontent.com/thumbnail-for-test', trashed: false },
  });
  const result = await service.streamPreview({ workspaceId: 'workspace-1', mediaId: media._id, userId: 'user-1', variant: 'thumbnail' });
  assert.equal(result.source, 'file');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].options.redirect, 'manual');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer access-token-for-tests');
});

test('unsupported Drive files are rejected before their content is streamed', async () => {
  const media = { _id: 'media-pdf', workspace: 'workspace-1', googleConnection: 'connection-1', driveFileId: 'drive-pdf', filename: 'document.pdf', mimeType: 'application/pdf' };
  const { service, calls } = previewHarness({
    media,
    connection: { _id: 'connection-1', user: 'user-1', workspace: 'workspace-1' },
    metadata: { id: media.driveFileId, name: media.filename, mimeType: 'application/pdf', size: '10', trashed: false },
  });
  await assert.rejects(() => service.streamPreview({ workspaceId: 'workspace-1', mediaId: media._id, userId: 'user-1' }), { code: 'drive_file_invalid' });
  assert.equal(calls.length, 1);
});

test('Drive retrieval failures remain actionable and do not leak credentials in diagnostics', async (t) => {
  const media = { _id: 'media-failed-drive', workspace: 'workspace-1', googleConnection: 'connection-1', driveFileId: 'drive-failed', filename: 'photo.png', mimeType: 'image/png' };
  const error = Object.assign(new Error('Bearer secret-token failed'), { response: { status: 503, data: { error: { message: 'Drive unavailable' } } } });
  const logs = [];
  t.mock.method(console, 'warn', (...args) => logs.push(args));
  const { service } = previewHarness({ media, connection: { _id: 'connection-1', user: 'user-1', workspace: 'workspace-1' }, metadataError: error });
  await assert.rejects(() => service.streamPreview({ workspaceId: 'workspace-1', mediaId: media._id, userId: 'user-1' }), (failure) => {
    assert.equal(failure, error);
    return true;
  });
  assert.equal(JSON.stringify(logs).includes('secret-token'), false);
});

test('legacy connection fallback accepts the authenticated owner when the connection service cannot resolve it', async () => {
  const media = { _id: 'media-legacy-fallback-owner', workspace: 'workspace-1', googleConnection: 'connection-legacy', driveFileId: 'drive-legacy-fallback-owner', filename: 'WhatsApp Image 2026-11-26.jpeg', mimeType: 'image/jpeg' };
  const { service } = previewHarness({
    media,
    connection: { _id: 'connection-legacy', user: 'user-1' },
    resolveConnection: null,
    metadata: { id: media.driveFileId, name: media.filename, mimeType: 'image/jpeg', trashed: false },
  });
  const result = await service.streamPreview({ workspaceId: 'workspace-1', mediaId: media._id, userId: 'user-1', variant: 'full' });
  assert.equal(result.mimeType, 'image/jpeg');
});

test('legacy connections are restricted to the authenticated owner and missing user IDs fail closed', async () => {
  const media = { _id: 'media-legacy-owner', workspace: 'workspace-1', googleConnection: 'connection-legacy', driveFileId: 'drive-legacy-owner', filename: 'photo.jpg', mimeType: 'image/jpeg' };
  let filter;
  const service = createGoogleDriveMediaService({
    connectionService: { withAccessToken: async () => { throw new Error('Drive must not be called'); }, resolve: async () => null },
    mediaModel: { findOne: () => query(media) },
    connectionModel: { findOne: (value) => { filter = value; return { select: () => query(null) }; } },
  });
  await assert.rejects(() => service.streamPreview({ workspaceId: 'workspace-1', mediaId: media._id, userId: 'user-2' }), { code: 'media_connection_unavailable' });
  assert.deepEqual(filter.$or, [
    { workspace: 'workspace-1' },
    { workspace: { $exists: false }, user: 'user-2' },
  ]);
  await assert.rejects(() => service.streamPreview({ workspaceId: 'workspace-1', mediaId: media._id }), { code: 'media_preview_auth_required' });
});

test('preview retrieval is workspace-scoped and cannot read another workspace record', async () => {
  const service = createGoogleDriveMediaService({
    connectionService: { withAccessToken: async () => { throw new Error('Drive must not be called'); } },
    mediaModel: { findOne: (filter) => query(filter.workspace === 'workspace-1' ? null : { _id: 'media-2' }) },
  });
  await assert.rejects(() => service.streamPreview({ workspaceId: 'workspace-1', mediaId: 'media-2', userId: 'user-2' }), { code: 'media_not_found' });
});

test('JPG aliases and common WhatsApp image extensions normalize to supported MIME types', () => {
  assert.equal(normalizeImageMimeType('image/jpg'), 'image/jpeg');
  assert.equal(normalizeImageMimeType('IMAGE/JPEG'), 'image/jpeg');
  assert.equal(normalizeImageMimeType('', 'WhatsApp Image 2026-11-26.jpg'), 'image/jpeg');
  assert.equal(normalizeImageMimeType('', 'WhatsApp Image 2026-11-26.jpeg'), 'image/jpeg');
  assert.equal(normalizeImageMimeType('', 'WhatsApp Image 2026-11-26.png'), 'image/png');
  assert.equal(normalizeImageMimeType('', 'document.pdf'), null);
});
