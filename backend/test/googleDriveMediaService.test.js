import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createGoogleDriveMediaService, driveProviderDiagnostics } from '../services/googleDriveMediaService.js';
import { mediaErrorResponse, normalizeGoogleScopeId } from '../controllers/googleDriveMediaController.js';

test('Drive media scope accepts Google resource names and normalizes them to stored IDs', () => {
  assert.equal(normalizeGoogleScopeId('accounts/123'), '123');
  assert.equal(normalizeGoogleScopeId('locations/456'), '456');
  assert.equal(normalizeGoogleScopeId('accounts/123/locations/456'), '456');
  assert.equal(normalizeGoogleScopeId('456'), '456');
  assert.equal(normalizeGoogleScopeId(undefined), '');
});

test('Drive provider failures map to safe actionable responses without exposing numeric provider codes', () => {
  assert.deepEqual(mediaErrorResponse(Object.assign(new Error('forbidden'), { code: 403, response: { status: 403, data: { error: { status: 'PERMISSION_DENIED', message: 'private details' } } } })), { status: 502, code: 'drive_provider_forbidden', error: 'Google Drive denied access for this connection. Verify Drive API access and reauthorize Google if required.' });
  assert.deepEqual(mediaErrorResponse({ code: 'drive_scope_required', status: 409 }), { status: 409, code: 'drive_reauthorization_required', error: 'Reconnect Google to grant Google Drive access.' });
  assert.deepEqual(mediaErrorResponse({ code: 'admin_required', status: 403, message: 'Administrator access is required to upload media.' }), { status: 403, code: 'admin_required', error: 'Administrator access is required to upload media.' });
  assert.deepEqual(mediaErrorResponse({ code: '403', response: { data: { error: { errors: [{ reason: 'accessNotConfigured', message: 'Drive API is disabled.' }] } } } }), { status: 502, code: 'drive_provider_forbidden', error: 'Google Drive denied access for this connection. Verify Drive API access and reauthorize Google if required.' });
});

test('Drive provider diagnostics expose stage and safe reason fields without tokens or file contents', () => {
  const diagnostics = driveProviderDiagnostics({ response: { status: 403, data: { error: { message: 'Access denied', errors: [{ reason: 'insufficientFilePermissions', message: 'The file is not accessible.' }] } } }, message: 'Bearer secret-token' }, 'folder_lookup');
  assert.deepEqual(diagnostics, { stage: 'folder_lookup', httpStatus: 403, providerReason: 'insufficientFilePermissions', providerMessage: 'The file is not accessible.', providerCode: undefined });
  assert.equal(JSON.stringify(diagnostics).includes('secret-token'), false);
});

test('Drive media reservations are atomic and idempotent for a publication', async () => {
  const calls = [];
  let invocation = 0;
  const rows = {
    findOneAndUpdate: (filter, update) => { calls.push({ filter, update }); invocation += 1; return { lean: async () => invocation === 1 ? null : { _id: 'asset-1', driveFileId: 'file-1', status: 'RESERVED' } }; },
    updateOne: async () => ({ matchedCount: 1 }),
  };
  const service = createGoogleDriveMediaService({ connectionService: { withAccessToken: async (_user, operation) => ({ data: await operation('token') }) }, mediaModel: rows, driveFactory: () => ({}) });
  const first = await service.reserve({ workspaceId: 'workspace-1', publicationId: 'operation-1' });
  const second = await service.reserve({ workspaceId: 'workspace-1', publicationId: 'operation-1' });
  assert.equal(first.driveFileId, 'file-1');
  assert.equal(second.driveFileId, 'file-1');
  assert.equal(calls.length, 3);
  assert.equal(calls[0].filter.status, 'RESERVED');
  assert.equal(calls[1].filter.status, 'AVAILABLE');
});

test('reserved media receives an expiring signed HTTPS proxy URL', () => {
  const old = { secret: process.env.GOOGLE_POST_MEDIA_PROXY_SECRET, origin: process.env.PUBLIC_API_URL };
  process.env.GOOGLE_POST_MEDIA_PROXY_SECRET = 'x'.repeat(32);
  process.env.PUBLIC_API_URL = 'https://api.example.test';
  try {
    const service = createGoogleDriveMediaService({ connectionService: { withAccessToken: async () => ({}) }, mediaModel: {} });
    const url = service.publishSource({ workspace: 'workspace-1', driveFileId: 'file-1', publicationId: 'operation-1', reservationToken: 'reservation-1', reservedAt: new Date() });
    assert.match(url, /^https:\/\/api\.example\.test\/api\/google-post-media\/proxy\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const token = service.verifyProxyToken(url.split('/').pop());
    assert.equal(token.workspace, 'workspace-1'); assert.equal(token.fileId, 'file-1'); assert.equal(token.publicationId, 'operation-1'); assert.equal(token.reservationToken, 'reservation-1'); assert.ok(Number.isSafeInteger(token.exp));
  } finally { if (old.secret === undefined) delete process.env.GOOGLE_POST_MEDIA_PROXY_SECRET; else process.env.GOOGLE_POST_MEDIA_PROXY_SECRET = old.secret; if (old.origin === undefined) delete process.env.PUBLIC_API_URL; else process.env.PUBLIC_API_URL = old.origin; }
});

test('proxy rejects invalid and expired tokens and streams only reserved workspace media', async () => {
  const old = { secret: process.env.GOOGLE_POST_MEDIA_PROXY_SECRET, origin: process.env.PUBLIC_API_URL };
  process.env.GOOGLE_POST_MEDIA_PROXY_SECRET = 'y'.repeat(32); process.env.PUBLIC_API_URL = 'https://api.example.test';
  try {
    let clock = Date.now();
    const media = { workspace: 'workspace-1', driveFileId: 'file-1', publicationId: 'operation-1', reservationToken: 'reservation-1', status: 'RESERVED', googleConnection: 'connection-1', mimeType: 'image/png', reservedAt: new Date(clock) };
    const service = createGoogleDriveMediaService({ now: () => clock, connectionService: { withAccessToken: async (_user, operation) => ({ data: await operation({ files: { get: async () => ({ data: Readable.from(['image']), headers: { 'content-length': '5' } }) } }) }) }, driveFactory: () => ({ files: { get: async () => ({ data: Readable.from(['image']), headers: { 'content-length': '5' } }) } }), mediaModel: { findOne: (filter) => ({ lean: async () => filter.workspace === 'workspace-1' ? media : null }) }, connectionModel: { findOne: () => ({ select: () => ({ lean: async () => ({ user: 'user-1' }) }) }) } });
    const token = service.publishSource(media).split('/').pop();
    const streamed = await service.streamProxy(token);
    assert.equal(streamed.mimeType, 'image/png'); assert.equal(streamed.size, '5');
    const otherWorkspaceToken = service.publishSource({ ...media, workspace: 'workspace-2' }).split('/').pop();
    await assert.rejects(() => service.streamProxy(otherWorkspaceToken), { code: 'drive_proxy_media_unavailable' });
    await assert.rejects(() => service.streamProxy(`${token}tampered`), { code: 'drive_proxy_token_invalid' });
    clock += 24 * 60 * 60 * 1000 + 1;
    await assert.rejects(() => service.streamProxy(token), { code: 'drive_proxy_token_invalid' });
  } finally { if (old.secret === undefined) delete process.env.GOOGLE_POST_MEDIA_PROXY_SECRET; else process.env.GOOGLE_POST_MEDIA_PROXY_SECRET = old.secret; if (old.origin === undefined) delete process.env.PUBLIC_API_URL; else process.env.PUBLIC_API_URL = old.origin; }
});

test('new media batches require at least ten validated images', async () => {
  const service = createGoogleDriveMediaService({ connectionService: { withAccessToken: async () => ({}) }, mediaModel: {} });
  await assert.rejects(() => service.uploadBatch({ workspaceId: 'workspace-1', connectionId: 'connection-1', userId: 'user-1', files: [] }), { code: 'media_batch_minimum' });
});
