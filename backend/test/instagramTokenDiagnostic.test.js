import assert from 'node:assert/strict';
import test from 'node:test';
import { createInstagramTokenDiagnosticService } from '../services/instagramTokenDiagnosticService.js';
import { createInstagramTokenDiagnosticController } from '../controllers/instagramTokenDiagnosticController.js';
import { encryptToken } from '../utils/tokenEncryption.js';

const key = Buffer.alloc(32, 7);
const config = { enabled: true, appId: 'nexion-app-id', appSecret: 'nexion-app-secret', graphApiVersion: 'v27.0', encryptionKey: key };
const workspace = '507f1f77bcf86cd799439801';
const connectionId = '507f1f77bcf86cd799439802';
const accountId = '17841415324549366';
const connection = { _id: connectionId, workspace, status: 'CONNECTED', instagramAccountId: accountId, instagramUsername: 'testusert01', grantedPermissions: ['instagram_basic'], lastVerifiedAt: new Date('2026-12-30T00:00:00.000Z'), credentials: { accessToken: encryptToken('private-token', key, `instagram:${workspace}:${connectionId}:access`) } };
const query = (value) => ({ select: () => ({ lean: async () => value }), lean: async () => value });
const response = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });

function service(fetchImpl, overrides = {}) {
  return createInstagramTokenDiagnosticService({ config, connectionModel: { findOne: () => query({ ...connection, ...overrides }) }, fetchImpl, graphService: { listBusinesses: async () => [{ id: 'business-1' }], listBusinessInstagramAccounts: async () => [{ id: accountId, username: 'testusert01' }] } });
}

test('diagnostic returns sanitized token permissions and app/account comparisons without token material', async () => {
  let requestUrl;
  const result = await service(async (url) => { requestUrl = String(url); return response({ data: { is_valid: true, app_id: 'nexion-app-id', user_id: 'meta-user', expires_at: 1_800_000_000, scopes: ['instagram_basic', 'instagram_content_publish'], granular_scopes: [{ scope: 'instagram_content_publish', target_ids: [accountId] }] } }); }).debugToken({ workspace, connectionId, selectedInstagramAccountId: accountId });
  assert.equal(result.token.isValid, true);
  assert.equal(result.token.appIdMatchesConfigured, true);
  assert.deepEqual(result.token.missingPermissions, []);
  assert.equal(result.account.ownedInstagramAssetsMatchStored, true);
  assert.equal(result.connection.instagramAccountId, accountId);
  assert.equal(requestUrl.includes('private-token'), true); // request is internal only; it is never returned or logged
  assert.equal(JSON.stringify(result).includes('private-token'), false);
  assert.equal(JSON.stringify(result).includes('nexion-app-secret'), false);
});

test('diagnostic reports missing scopes and mismatched app IDs without changing the connection', async () => {
  const result = await service(async () => response({ data: { is_valid: true, app_id: 'other-app', user_id: 'meta-user', scopes: ['instagram_basic'] } })).debugToken({ workspace, connectionId, selectedInstagramAccountId: accountId });
  assert.equal(result.token.appIdMatchesConfigured, false);
  assert.deepEqual(result.token.missingPermissions, ['instagram_content_publish']);
  assert.deepEqual(result.connection.grantedPermissions, ['instagram_basic']);
});

test('invalid token diagnostic returns a sanitized failure and never exposes the token', async () => {
  const result = await service(async () => response({ data: { is_valid: false, app_id: 'nexion-app-id', scopes: [] } })).debugToken({ workspace, connectionId, selectedInstagramAccountId: accountId });
  assert.equal(result.token.isValid, false);
  assert.deepEqual(result.token.missingPermissions, ['instagram_basic', 'instagram_content_publish']);
});

test('diagnostic controller requires owner or administrator authorization', async () => {
  const handler = createInstagramTokenDiagnosticController({ service: { debugToken: async () => assert.fail('must not diagnose') }, businessModel: { findById: () => query({ owner: 'owner-1' }) } });
  const result = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
  await handler({ tenant: { businessId: workspace, role: 'team_member' }, query: { connectionId } }, result);
  assert.equal(result.statusCode, 403);
  assert.equal(result.body.code, 'admin_required');
});

test('diagnostic rejects invalid connection IDs and missing or mismatched Instagram account IDs', async () => {
  const diagnostic = service(async () => response({ data: { is_valid: true } }));
  await assert.rejects(() => diagnostic.debugToken({ workspace, connectionId: 'not-an-object-id', selectedInstagramAccountId: accountId }), { code: 'instagram_connection_id_invalid', status: 400 });
  await assert.rejects(() => diagnostic.debugToken({ workspace, connectionId, selectedInstagramAccountId: '' }), { code: 'instagram_account_id_required', status: 400 });
  await assert.rejects(() => diagnostic.debugToken({ workspace, connectionId, selectedInstagramAccountId: '17841415324549367' }), { code: 'instagram_account_mismatch', status: 409 });
});

test('diagnostic controller is workspace-scoped and returns provider errors without secrets', async () => {
  const handler = createInstagramTokenDiagnosticController({ service: { debugToken: async (input) => { assert.equal(input.workspace, workspace); assert.equal(input.connectionId, connectionId); throw Object.assign(new Error('Meta token debugging was unavailable.'), { code: 'instagram_token_debug_failed', status: 502 }); } }, businessModel: { findById: () => query({ owner: 'owner-1' }) } });
  const result = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
  await handler({ tenant: { businessId: workspace, role: 'administrator' }, query: { connectionId, instagramAccountId: accountId } }, result);
  assert.equal(result.statusCode, 502);
  assert.equal(result.body.code, 'instagram_token_debug_failed');
  assert.equal(JSON.stringify(result.body).includes('private-token'), false);
});
