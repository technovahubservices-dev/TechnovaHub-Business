import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createGoogleDriveMediaService, driveProviderDiagnostics } from '../services/googleDriveMediaService.js';
import { mediaErrorResponse, normalizeGoogleScopeId } from '../controllers/googleDriveMediaController.js';

const validPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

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
  const diagnostics = driveProviderDiagnostics({ response: { status: 403, data: { error: { message: 'Access denied', errors: [{ reason: 'insufficientFilePermissions', message: 'The file is not accessible.' }] } } }, message: 'Bearer secret-token' }, 'folder_lookup', 'request-1');
  assert.deepEqual(diagnostics, { stage: 'folder_lookup', httpStatus: 403, providerReason: 'insufficientFilePermissions', providerMessage: 'The file is not accessible.', providerCode: undefined, requestId: 'request-1' });
  assert.equal(JSON.stringify(diagnostics).includes('secret-token'), false);
});

test('Drive authorization failures retain provider stage and request correlation without exposing credentials', async () => {
  const providerError = Object.assign(new Error('Drive API is disabled'), {
    code: '403',
    response: { status: 403, data: { error: { errors: [{ reason: 'accessNotConfigured', message: 'Enable the Drive API.' }] } } },
  });
  const service = createGoogleDriveMediaService({
    connectionService: { withAccessToken: async () => ({ providerError }) },
    mediaModel: {},
  });
  const files = Array.from({ length: 10 }, (_, index) => ({ path: `file-${index}`, originalname: `file-${index}.png`, mimetype: 'image/png', size: 1 }));
  await assert.rejects(() => service.uploadBatch({ workspaceId: 'workspace-1', connectionId: 'connection-1', userId: 'user-1', requestId: 'request-1', files }), (error) => {
    assert.equal(error.driveStage, 'folder_lookup');
    assert.equal(error.driveRequestId, 'request-1');
    assert.equal(driveProviderDiagnostics(error, error.driveStage, error.driveRequestId).providerReason, 'accessNotConfigured');
    assert.equal(JSON.stringify(error).includes('Bearer'), false);
    return true;
  });
});

test('missing Drive authorization is surfaced before any provider operation', async () => {
  let called = false;
  const service = createGoogleDriveMediaService({
    connectionService: { withAccessToken: async () => { called = true; return { connectionStatus: 'reauthorization_required' }; } },
    mediaModel: {},
  });
  const files = Array.from({ length: 10 }, (_, index) => ({ path: `file-${index}`, originalname: `file-${index}.png`, mimetype: 'image/png', size: 1 }));
  await assert.rejects(() => service.uploadBatch({ workspaceId: 'workspace-1', connectionId: 'connection-1', userId: 'user-1', files }), { code: 'drive_scope_required', status: 409 });
  assert.equal(called, true);
});

test('a valid ten-image batch uploads through folder lookup and preserves each Drive file', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'drive-media-test-'));
  try {
    const files = [];
    for (let index = 0; index < 10; index += 1) {
      const filePath = path.join(directory, `${index}.png`);
      await writeFile(filePath, Buffer.from('image'));
      files.push({ path: filePath, originalname: `${index}.png`, mimetype: 'image/png', size: 5 });
    }
    let created = 0;
    const rows = [];
    const drive = {
      files: {
        list: async () => ({ data: { files: [] } }),
        create: async () => {
          created += 1;
          return { data: { id: created === 1 ? 'folder-1' : `file-${created - 1}`, name: `${created}.png`, mimeType: 'image/png' } };
        },
      },
    };
    const service = createGoogleDriveMediaService({
      connectionService: { withAccessToken: async (_user, operation) => ({ data: await operation('token') }) },
      driveFactory: () => drive,
      mediaModel: { create: async (row) => { const value = { ...row, toObject: () => ({ ...row }) }; rows.push(value); return value; } },
    });
    const result = await service.uploadBatch({ workspaceId: 'workspace-1', connectionId: 'connection-1', userId: 'user-1', requestId: 'request-2', files });
    assert.equal(result.media.length, 10);
    assert.equal(rows.length, 10);
    assert.deepEqual(rows.map((row) => row.driveFileId), Array.from({ length: 10 }, (_, index) => `file-${index + 1}`));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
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

test('a selected Drive image reservation is constrained to that exact AVAILABLE media ID', async () => {
  const calls = [];
  let invocation = 0;
  const mediaModel = {
    findOneAndUpdate: (filter) => { calls.push(filter); invocation += 1; return { lean: async () => invocation === 1 ? null : ({ _id: 'asset-selected', driveFileId: 'file-selected', status: 'RESERVED' }) }; },
  };
  const service = createGoogleDriveMediaService({ connectionService: { withAccessToken: async (_user, operation) => ({ data: await operation('token') }) }, mediaModel, driveFactory: () => ({}) });
  const result = await service.reserve({ workspaceId: 'workspace-1', publicationId: 'operation-1', mediaId: 'asset-selected' });
  assert.equal(result._id, 'asset-selected');
  assert.deepEqual(calls[0], { workspace: 'workspace-1', publicationId: 'operation-1', status: 'RESERVED', _id: 'asset-selected' });
  assert.deepEqual(calls[1], { workspace: 'workspace-1', status: 'AVAILABLE', _id: 'asset-selected' });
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

test('proxy URL for a publication scheduled beyond 24 hours remains valid through the scheduled time', () => {
  const old = { secret: process.env.GOOGLE_POST_MEDIA_PROXY_SECRET, origin: process.env.PUBLIC_API_URL, ttl: process.env.MEDIA_URL_TTL_SECONDS };
  process.env.GOOGLE_POST_MEDIA_PROXY_SECRET = 'z'.repeat(32); process.env.PUBLIC_API_URL = 'https://api.example.test'; process.env.MEDIA_URL_TTL_SECONDS = String(7 * 24 * 60 * 60);
  try {
    const now = Date.parse('2027-01-01T00:00:00.000Z');
    const service = createGoogleDriveMediaService({ now: () => now, connectionService: { withAccessToken: async () => ({}) }, mediaModel: {} });
    const scheduledAt = Date.parse('2027-01-03T00:00:00.000Z');
    const token = service.verifyProxyToken(service.publishSource({ workspace: 'workspace-1', driveFileId: 'file-1', publicationId: 'operation-1', reservationToken: 'reservation-1', reservedAt: new Date(now), scheduledAt: new Date(scheduledAt) }).split('/').pop());
    assert.ok(token.exp > Math.floor(scheduledAt / 1000));
  } finally { if (old.secret === undefined) delete process.env.GOOGLE_POST_MEDIA_PROXY_SECRET; else process.env.GOOGLE_POST_MEDIA_PROXY_SECRET = old.secret; if (old.origin === undefined) delete process.env.PUBLIC_API_URL; else process.env.PUBLIC_API_URL = old.origin; if (old.ttl === undefined) delete process.env.MEDIA_URL_TTL_SECONDS; else process.env.MEDIA_URL_TTL_SECONDS = old.ttl; }
});

test('proxy rejects invalid and expired tokens and streams only reserved workspace media', async () => {
  const old = { secret: process.env.GOOGLE_POST_MEDIA_PROXY_SECRET, origin: process.env.PUBLIC_API_URL, ttl: process.env.MEDIA_URL_TTL_SECONDS };
  process.env.GOOGLE_POST_MEDIA_PROXY_SECRET = 'y'.repeat(32); process.env.PUBLIC_API_URL = 'https://api.example.test'; process.env.MEDIA_URL_TTL_SECONDS = '300';
  try {
    let clock = Date.now();
    const media = { workspace: 'workspace-1', driveFileId: 'file-1', publicationId: 'operation-1', reservationToken: 'reservation-1', status: 'RESERVED', googleConnection: 'connection-1', mimeType: 'image/png', reservedAt: new Date(clock) };
    const service = createGoogleDriveMediaService({ now: () => clock, connectionService: { withAccessToken: async (_user, operation) => ({ data: await operation({ files: { get: async () => ({ data: Readable.from(validPng), headers: { 'content-length': String(validPng.length) } }) } }) }) }, driveFactory: () => ({ files: { get: async () => ({ data: Readable.from(validPng), headers: { 'content-length': String(validPng.length) } }) } }), mediaModel: { findOne: (filter) => ({ lean: async () => filter.workspace === 'workspace-1' ? media : null }) }, connectionModel: { findOne: () => ({ select: () => ({ lean: async () => ({ user: 'user-1' }) }) }) } });
    const token = service.publishSource(media).split('/').pop();
    const streamed = await service.streamProxy(token);
    assert.equal(streamed.mimeType, 'image/png'); assert.equal(streamed.size, validPng.length);
    const otherWorkspaceToken = service.publishSource({ ...media, workspace: 'workspace-2' }).split('/').pop();
    await assert.rejects(() => service.streamProxy(otherWorkspaceToken), { code: 'drive_proxy_media_unavailable' });
    await assert.rejects(() => service.streamProxy(`${token}tampered`), { code: 'drive_proxy_token_invalid' });
    clock += 300 * 1000 + 1;
    await assert.rejects(() => service.streamProxy(token), { code: 'drive_proxy_token_invalid' });
  } finally { if (old.secret === undefined) delete process.env.GOOGLE_POST_MEDIA_PROXY_SECRET; else process.env.GOOGLE_POST_MEDIA_PROXY_SECRET = old.secret; if (old.origin === undefined) delete process.env.PUBLIC_API_URL; else process.env.PUBLIC_API_URL = old.origin; if (old.ttl === undefined) delete process.env.MEDIA_URL_TTL_SECONDS; else process.env.MEDIA_URL_TTL_SECONDS = old.ttl; }
});

test('new media batches require at least ten validated images', async () => {
  const service = createGoogleDriveMediaService({ connectionService: { withAccessToken: async () => ({}) }, mediaModel: {} });
  await assert.rejects(() => service.uploadBatch({ workspaceId: 'workspace-1', connectionId: 'connection-1', userId: 'user-1', files: [] }), { code: 'media_batch_minimum' });
});

test('single GMBOT upload validates content, stores pending review, and uses the workspace connection', async () => {
  const rows = [];
  const drive = {
    files: {
      list: async () => ({ data: { files: [{ id: 'folder-1' }] } }),
      create: async () => ({ data: { id: 'file-1', mimeType: 'image/png' } }),
    },
  };
  const service = createGoogleDriveMediaService({
    connectionService: { withAccessToken: async (_user, operation) => ({ data: await operation('token') }) },
    connectionModel: { findOne: () => ({ select: () => ({ lean: async () => ({ _id: 'connection-1' }) }) }) },
    driveFactory: () => drive,
    mediaModel: {
      create: async (row) => { const value = { _id: 'media-1', ...row, toObject: () => ({ _id: 'media-1', ...row }) }; rows.push(value); return value; },
    },
  });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const file = { originalname: 'promo.png', mimetype: 'image/png', size: png.length, buffer: png };
  const result = await service.uploadSingle({ file, workspaceId: 'workspace-1', connectionId: 'connection-1', userId: 'user-1' });
  assert.equal(result.reviewStatus, 'PENDING_REVIEW');
  assert.equal(rows[0].status, 'PENDING_REVIEW');
  assert.equal(rows[0].workspace, 'workspace-1');
  assert.equal(rows[0].googleConnection, 'connection-1');
});

test('single GMBOT upload rejects invalid content and connections outside the workspace', async () => {
  const service = createGoogleDriveMediaService({
    connectionService: { withAccessToken: async () => ({}) },
    connectionModel: { findOne: () => ({ select: () => ({ lean: async () => null }) }) },
    mediaModel: {},
  });
  await assert.rejects(() => service.uploadSingle({ file: { originalname: 'bad.png', mimetype: 'image/png', size: 3, buffer: Buffer.from('bad') }, workspaceId: 'workspace-1', connectionId: 'connection-1', userId: 'user-1' }), { code: 'media_file_invalid' });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  await assert.rejects(() => service.uploadSingle({ file: { originalname: 'good.png', mimetype: 'image/png', size: png.length, buffer: png }, workspaceId: 'workspace-1', connectionId: 'connection-1', userId: 'user-1' }), { code: 'drive_connection_not_owned' });
});

test('media approval and rejection are explicit pending-only transitions', async () => {
  const updates = [];
  const mediaModel = {
    findOneAndUpdate: (filter, update) => {
      updates.push({ filter, update });
      return { lean: async () => ({ _id: filter._id, status: update.$set.status }) };
    },
  };
  const service = createGoogleDriveMediaService({ connectionService: { withAccessToken: async () => ({}) }, mediaModel, now: () => Date.parse('2026-12-24T12:00:00.000Z') });
  const approved = await service.approve({ workspaceId: 'workspace-1', mediaId: 'media-1', userId: 'owner-1' });
  const rejected = await service.reject({ workspaceId: 'workspace-1', mediaId: 'media-2', userId: 'owner-1', reason: 'Needs revision' });
  assert.equal(approved.status, 'AVAILABLE');
  assert.equal(rejected.status, 'REJECTED');
  assert.equal(updates[0].filter.status, 'PENDING_REVIEW');
  assert.equal(updates[1].filter.status, 'PENDING_REVIEW');
  assert.equal(updates[0].update.$set.reviewedBy, 'owner-1');
  assert.equal(updates[0].update.$set.reviewedAt.toISOString(), '2026-12-24T12:00:00.000Z');
  assert.equal(updates[1].update.$set.rejectionReason, 'Needs revision');
});

test('reservation continues to select only approved AVAILABLE media', async () => {
  const filters = [];
  const mediaModel = {
    findOneAndUpdate: (filter) => {
      filters.push(filter);
      return { lean: async () => filters.length === 1 ? null : { _id: 'media-available', status: 'RESERVED' } };
    },
  };
  const service = createGoogleDriveMediaService({ connectionService: { withAccessToken: async () => ({}) }, mediaModel });
  await service.reserve({ workspaceId: 'workspace-1', publicationId: 'post-1' });
  assert.equal(filters[1].status, 'AVAILABLE');
  assert.notEqual(filters[1].status, 'PENDING_REVIEW');
});
