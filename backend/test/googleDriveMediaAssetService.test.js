import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import GoogleConnection from '../models/GoogleConnection.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import { createGoogleDriveMediaAssetService } from '../services/googleDriveMediaAssetService.js';

const query = (value) => ({ select: () => query(value), lean: async () => value });

test('Drive-backed composer upload stores scoped metadata and returns a public HTTPS proxy URL', async (t) => {
  const old = { secret: process.env.GOOGLE_POST_MEDIA_PROXY_SECRET, origin: process.env.PUBLIC_API_URL };
  process.env.GOOGLE_POST_MEDIA_PROXY_SECRET = 'x'.repeat(32); process.env.PUBLIC_API_URL = 'https://api.example.test';
  t.after(() => { for (const [key, value] of Object.entries({ GOOGLE_POST_MEDIA_PROXY_SECRET: old.secret, PUBLIC_API_URL: old.origin })) value === undefined ? delete process.env[key] : process.env[key] = value; });
  t.mock.method(GoogleLocationLink, 'findOne', () => query({ _id: 'link' }));
  t.mock.method(GoogleConnection, 'findOne', () => query({ _id: 'connection-1', user: 'user-1' }));
  const created = [];
  const drive = { files: { list: async () => ({ data: { files: [] } }), create: async ({ requestBody, media }) => { if (!requestBody.mimeType.includes('folder') && typeof media?.body?.pipe !== 'function') throw new Error('part.body.pipe is not a function'); return { data: { id: requestBody.mimeType.includes('folder') ? 'folder-1' : 'file-1' } }; } } };
  const service = createGoogleDriveMediaAssetService({
    connectionService: { withAccessToken: async (_user, operation) => ({ data: await operation('token') }) }, driveFactory: () => drive,
    assetModel: { create: async (row) => { const value = { _id: 'asset-1', ...row, toObject: () => ({ _id: 'asset-1', ...row }) }; created.push(value); return value; } },
  });
  const media = await service.upload({ workspaceId: 'workspace-1', connectionId: 'connection-1', accountId: 'account-1', locationId: 'location-1', userId: 'user-1', buffer: Buffer.from('image'), filename: 'safe.png', mimeType: 'image/png', size: 5, width: 2, height: 2 });
  assert.match(media.url, /^https:\/\/api\.example\.test\/api\/media\/file\//); assert.equal(created[0].driveFileId, 'file-1'); assert.equal(created[0].workspace, 'workspace-1');
});

test('Drive-backed media proxy revalidates JPEG metadata before streaming the scoped asset', async (t) => {
  const old = { secret: process.env.GOOGLE_POST_MEDIA_PROXY_SECRET, origin: process.env.PUBLIC_API_URL };
  process.env.GOOGLE_POST_MEDIA_PROXY_SECRET = 'y'.repeat(32); process.env.PUBLIC_API_URL = 'https://api.example.test';
  t.after(() => { for (const [key, value] of Object.entries({ GOOGLE_POST_MEDIA_PROXY_SECRET: old.secret, PUBLIC_API_URL: old.origin })) value === undefined ? delete process.env[key] : process.env[key] = value; });
  const asset = { _id: 'asset-1', workspace: 'workspace-1', googleConnection: 'connection-1', driveFileId: 'file-1', status: 'ready', mimeType: 'image/jpeg' };
  t.mock.method(GoogleConnection, 'findOne', () => query({ user: 'user-1' }));
  const service = createGoogleDriveMediaAssetService({ now: () => 1_000_000, connectionService: { withAccessToken: async (_user, operation) => ({ data: await operation('token') }) }, driveFactory: () => ({ files: { get: async ({ fields }) => fields ? { data: { id: 'file-1', mimeType: 'image/jpeg', size: '5', appProperties: { technovahubWorkspace: 'workspace-1' } } } : { data: Readable.from(['image']), headers: { 'content-length': '5' } } } }), assetModel: { findOne: () => query(asset) } });
  const token = service.tokenFor(asset).split('/').pop(); const result = await service.stream(token); assert.equal(result.mimeType, 'image/jpeg'); assert.equal(result.size, 5);
  await assert.rejects(() => service.stream('invalid'), { code: 'media_url_invalid' });
});

test('Drive-backed media proxy rejects a changed MIME type and oversized file before download', async (t) => {
  const old = { secret: process.env.GOOGLE_POST_MEDIA_PROXY_SECRET, origin: process.env.PUBLIC_API_URL };
  process.env.GOOGLE_POST_MEDIA_PROXY_SECRET = 'z'.repeat(32); process.env.PUBLIC_API_URL = 'https://api.example.test';
  t.after(() => { for (const [key, value] of Object.entries({ GOOGLE_POST_MEDIA_PROXY_SECRET: old.secret, PUBLIC_API_URL: old.origin })) value === undefined ? delete process.env[key] : process.env[key] = value; });
  const asset = { _id: 'asset-1', workspace: 'workspace-1', googleConnection: 'connection-1', driveFileId: 'file-1', status: 'ready', mimeType: 'image/jpeg' };
  t.mock.method(GoogleConnection, 'findOne', () => query({ user: 'user-1' }));
  for (const [metadata, code] of [
    [{ id: 'file-1', mimeType: 'image/png', size: '5', appProperties: { technovahubWorkspace: 'workspace-1' } }, 'drive_file_invalid'],
    [{ id: 'file-1', mimeType: 'image/jpeg', size: String(5 * 1024 * 1024 + 1), appProperties: { technovahubWorkspace: 'workspace-1' } }, 'drive_file_too_large'],
  ]) {
    let downloadCalls = 0;
    const service = createGoogleDriveMediaAssetService({ connectionService: { withAccessToken: async (_user, operation) => ({ data: await operation('token') }) }, driveFactory: () => ({ files: { get: async ({ fields }) => { if (fields) return { data: metadata }; downloadCalls += 1; return { data: Readable.from(['image']) }; } } }), assetModel: { findOne: () => query(asset) } });
    const token = service.tokenFor(asset).split('/').pop();
    await assert.rejects(() => service.stream(token), { code });
    assert.equal(downloadCalls, 0);
  }
});

test('Drive-backed media proxy cannot resolve an asset outside the token workspace', async (t) => {
  const old = { secret: process.env.GOOGLE_POST_MEDIA_PROXY_SECRET, origin: process.env.PUBLIC_API_URL };
  process.env.GOOGLE_POST_MEDIA_PROXY_SECRET = 'w'.repeat(32); process.env.PUBLIC_API_URL = 'https://api.example.test';
  t.after(() => { for (const [key, value] of Object.entries({ GOOGLE_POST_MEDIA_PROXY_SECRET: old.secret, PUBLIC_API_URL: old.origin })) value === undefined ? delete process.env[key] : process.env[key] = value; });
  let filter;
  const asset = { _id: 'asset-1', workspace: 'workspace-2', googleConnection: 'connection-2', driveFileId: 'file-2', status: 'ready', mimeType: 'image/jpeg' };
  const service = createGoogleDriveMediaAssetService({ now: () => 1_000_000, connectionService: { withAccessToken: async () => { throw new Error('Drive must not be called'); } }, assetModel: { findOne: (queryFilter) => { filter = queryFilter; return query(null); } } });
  const token = service.tokenFor({ ...asset, workspace: 'workspace-1' }).split('/').pop();
  await assert.rejects(() => service.stream(token), { code: 'media_not_found' });
  assert.equal(filter.workspace, 'workspace-1');
  assert.notEqual(filter.workspace, asset.workspace);
});

test('Drive-backed media proxy rejects a Drive file whose workspace marker does not match the signed asset', async (t) => {
  const old = { secret: process.env.GOOGLE_POST_MEDIA_PROXY_SECRET, origin: process.env.PUBLIC_API_URL };
  process.env.GOOGLE_POST_MEDIA_PROXY_SECRET = 'v'.repeat(32); process.env.PUBLIC_API_URL = 'https://api.example.test';
  t.after(() => { for (const [key, value] of Object.entries({ GOOGLE_POST_MEDIA_PROXY_SECRET: old.secret, PUBLIC_API_URL: old.origin })) value === undefined ? delete process.env[key] : process.env[key] = value; });
  const asset = { _id: 'asset-1', workspace: 'workspace-1', googleConnection: 'connection-1', driveFileId: 'file-1', status: 'ready', mimeType: 'image/jpeg' };
  t.mock.method(GoogleConnection, 'findOne', () => query({ user: 'user-1' }));
  const service = createGoogleDriveMediaAssetService({ connectionService: { withAccessToken: async (_user, operation) => ({ data: await operation('token') }) }, driveFactory: () => ({ files: { get: async ({ fields }) => fields ? { data: { id: 'file-1', mimeType: 'image/jpeg', size: '5', appProperties: { technovahubWorkspace: 'workspace-2' } } } : { data: Readable.from(['image']) } } }), assetModel: { findOne: () => query(asset) } });
  const token = service.tokenFor(asset).split('/').pop();
  await assert.rejects(() => service.stream(token), { code: 'media_not_found' });
});

test('Drive-backed upload removes a Drive orphan when MediaAsset persistence fails', async (t) => {
  t.mock.method(GoogleLocationLink, 'findOne', () => query({ _id: 'link' }));
  t.mock.method(GoogleConnection, 'findOne', () => query({ _id: 'connection-1', user: 'user-1' }));
  let deleted = 0;
  const drive = { files: { list: async () => ({ data: { files: [{ id: 'folder-1' }] } }), create: async () => ({ data: { id: 'file-1' } }), delete: async () => { deleted += 1; } } };
  const service = createGoogleDriveMediaAssetService({ connectionService: { withAccessToken: async (_user, operation) => ({ data: await operation('token') }) }, driveFactory: () => drive, assetModel: { create: async () => { throw new Error('database unavailable'); } } });
  await assert.rejects(() => service.upload({ workspaceId: 'workspace-1', connectionId: 'connection-1', accountId: 'account-1', locationId: 'location-1', userId: 'user-1', buffer: Buffer.from('image'), filename: 'safe.png', mimeType: 'image/png', size: 5 }), /database unavailable/);
  assert.equal(deleted, 1);
});
