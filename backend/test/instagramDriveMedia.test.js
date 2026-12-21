import assert from 'node:assert/strict';
import test from 'node:test';
import { createInstagramDriveMediaService } from '../services/instagramDriveMediaService.js';

const query = (value) => ({ select: () => query(value), lean: async () => value });

function driveHarness({ connection = { _id: 'google-1', user: 'user-1' }, asset = null, withAccessToken, driveFile = { mimeType: 'image/jpeg', size: '100', appProperties: { technovahubWorkspace: 'workspace-1' } } } = {}) {
  const created = [];
  const updates = [];
  const driveCalls = [];
  const drive = {
    files: {
      list: async () => ({ data: { files: [] } }),
      create: async ({ requestBody, media }) => {
        driveCalls.push({ operation: 'create', requestBody, media });
        return { data: { id: requestBody.mimeType.includes('folder') ? 'folder-1' : 'drive-file-1', mimeType: requestBody.mimeType } };
      },
      get: async (options) => { driveCalls.push({ operation: 'get', options }); return { data: { id: options.fileId, ...driveFile } }; },
      delete: async (options) => { driveCalls.push({ operation: 'delete', options }); },
    },
  };
  const assetModel = {
    create: async (row) => { const value = { _id: 'asset-1', ...row, toObject: () => ({ _id: 'asset-1', ...row }) }; created.push(value); return value; },
    updateOne: async (filter, update) => { updates.push({ filter, update }); return { matchedCount: 1, modifiedCount: 1 }; },
    findOne: () => query(asset),
  };
  const connectionModel = { findOne: () => query(connection) };
  const service = createInstagramDriveMediaService({
    connectionModel,
    assetModel,
    connectionService: { withAccessToken: withAccessToken || (async (_user, operation, options) => ({ data: await operation('access-token'), options })) },
    driveFactory: () => drive,
  });
  return { service, created, updates, driveCalls };
}

test('Instagram Drive upload is location-independent and stores a private workspace-scoped file', async (t) => {
  const previous = { secret: process.env.GOOGLE_POST_MEDIA_PROXY_SECRET, origin: process.env.PUBLIC_API_URL };
  process.env.GOOGLE_POST_MEDIA_PROXY_SECRET = 'x'.repeat(32);
  process.env.PUBLIC_API_URL = 'https://api.example.test';
  t.after(() => { for (const [key, value] of Object.entries({ GOOGLE_POST_MEDIA_PROXY_SECRET: previous.secret, PUBLIC_API_URL: previous.origin })) value === undefined ? delete process.env[key] : process.env[key] = value; });

  const { service, created, driveCalls } = driveHarness();
  const result = await service.upload({ workspaceId: 'workspace-1', connectionId: 'google-1', userId: 'user-1', buffer: Buffer.from('jpeg'), filename: 'instagram.jpg', mimeType: 'image/jpeg', size: 4, width: 2, height: 2 });
  assert.equal(created[0].workspace, 'workspace-1');
  assert.equal(created[0].googleConnection, 'google-1');
  assert.equal(created[0].driveFileId, 'drive-file-1');
  assert.equal(created[0].objectKey, 'drive:drive-file-1');
  assert.match(result.url, /^https:\/\/api\.example\.test\/api\/media\/file\//);
  assert.equal(driveCalls.some((call) => call.operation === 'create' && call.requestBody?.permissions), false);
  assert.equal(driveCalls.filter((call) => call.operation === 'create').length, 2);
});

test('Instagram Drive adapter rejects a connection outside the active workspace or user', async () => {
  const missing = driveHarness({ connection: null });
  await assert.rejects(() => missing.service.upload({ workspaceId: 'workspace-1', connectionId: 'other-google', userId: 'user-1', buffer: Buffer.from('jpeg'), filename: 'instagram.jpg', mimeType: 'image/jpeg', size: 4 }), { code: 'drive_connection_not_found' });

  const wrongUser = driveHarness({ connection: { _id: 'google-1', user: 'other-user' } });
  await assert.rejects(() => wrongUser.service.upload({ workspaceId: 'workspace-1', connectionId: 'google-1', userId: 'user-1', buffer: Buffer.from('jpeg'), filename: 'instagram.jpg', mimeType: 'image/jpeg', size: 4 }), { code: 'drive_connection_not_owned' });
});

test('Instagram Drive URL refresh verifies Drive access and returns a new signed proxy URL', async (t) => {
  const previous = { secret: process.env.GOOGLE_POST_MEDIA_PROXY_SECRET, origin: process.env.PUBLIC_API_URL };
  process.env.GOOGLE_POST_MEDIA_PROXY_SECRET = 'y'.repeat(32);
  process.env.PUBLIC_API_URL = 'https://api.example.test';
  t.after(() => { for (const [key, value] of Object.entries({ GOOGLE_POST_MEDIA_PROXY_SECRET: previous.secret, PUBLIC_API_URL: previous.origin })) value === undefined ? delete process.env[key] : process.env[key] = value; });

  const asset = { _id: 'asset-1', workspace: 'workspace-1', googleConnection: 'google-1', driveFileId: 'drive-file-1', status: 'ready' };
  const { service, driveCalls } = driveHarness({ asset });
  const first = await service.refreshForPublication({ workspaceId: 'workspace-1', assetId: 'asset-1', googleConnectionId: 'google-1', driveFileId: 'drive-file-1' });
  assert.match(first.url, /^https:\/\/api\.example\.test\/api\/media\/file\//);
  assert.equal(driveCalls.some((call) => call.operation === 'get' && call.options.fields === 'id,mimeType,size,appProperties'), true);
});

test('Instagram Drive upload surfaces Google reauthorization instead of falling back to local storage', async () => {
  const { service } = driveHarness({ withAccessToken: async () => ({ connectionStatus: 'reauthorization_required' }) });
  await assert.rejects(() => service.upload({ workspaceId: 'workspace-1', connectionId: 'google-1', userId: 'user-1', buffer: Buffer.from('jpeg'), filename: 'instagram.jpg', mimeType: 'image/jpeg', size: 4 }), (error) => error.code === 'drive_scope_required' && error.safeMessage === 'Reconnect Google Drive before using Instagram media.');
});

test('Instagram Drive refresh rejects a replaced file with the wrong content type or size', async (t) => {
  const previous = { secret: process.env.GOOGLE_POST_MEDIA_PROXY_SECRET, origin: process.env.PUBLIC_API_URL };
  process.env.GOOGLE_POST_MEDIA_PROXY_SECRET = 'z'.repeat(32);
  process.env.PUBLIC_API_URL = 'https://api.example.test';
  t.after(() => { for (const [key, value] of Object.entries({ GOOGLE_POST_MEDIA_PROXY_SECRET: previous.secret, PUBLIC_API_URL: previous.origin })) value === undefined ? delete process.env[key] : process.env[key] = value; });
  const asset = { _id: 'asset-1', workspace: 'workspace-1', googleConnection: 'google-1', driveFileId: 'drive-file-1', status: 'ready' };
  const wrongType = driveHarness({ asset, driveFile: { mimeType: 'image/png', size: '100', appProperties: { technovahubWorkspace: 'workspace-1' } } });
  await assert.rejects(() => wrongType.service.refreshForPublication({ workspaceId: 'workspace-1', assetId: 'asset-1' }), { code: 'drive_file_invalid' });
  const tooLarge = driveHarness({ asset, driveFile: { mimeType: 'image/jpeg', size: String(5 * 1024 * 1024 + 1), appProperties: { technovahubWorkspace: 'workspace-1' } } });
  await assert.rejects(() => tooLarge.service.refreshForPublication({ workspaceId: 'workspace-1', assetId: 'asset-1' }), { code: 'drive_file_too_large' });
});
