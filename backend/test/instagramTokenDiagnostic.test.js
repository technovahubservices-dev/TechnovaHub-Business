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
  return createInstagramTokenDiagnosticService({ config, connectionModel: { findOne: () => query({ ...connection, ...overrides }) }, fetchImpl, graphService: { listBusinesses: async () => [{ id: 'business-1' }], listBusinessInstagramAccounts: async () => [{ id: accountId, username: 'testusert01' }], listUserPages: async () => [{ id: 'page-1', name: 'Technova Hub', tasks: ['MANAGE'], instagramAccountIds: [accountId] }], listBusinessPages: async () => [{ id: 'page-1', name: 'Technova Hub', tasks: ['MANAGE'], instagramAccountIds: [accountId] }] } });
}

test('diagnostic returns sanitized token permissions and app/account comparisons without token material', async () => {
  let requestUrl;
  const result = await service(async (url) => { requestUrl = String(url); return response({ data: { is_valid: true, app_id: 'nexion-app-id', user_id: 'meta-user', expires_at: 1_800_000_000, metadata: { auth_type: 'user_access_token' }, profile_id: 'page-profile-1', scopes: ['instagram_basic', 'instagram_content_publish', 'pages_read_engagement'], granular_scopes: [{ scope: 'instagram_content_publish', target_ids: [accountId] }] } }); }).debugToken({ workspace, connectionId, selectedInstagramAccountId: accountId });
  assert.equal(result.token.isValid, true);
  assert.equal(result.token.appIdMatchesConfigured, true);
  assert.deepEqual(result.token.missingPermissions, []);
  assert.equal(result.account.ownedInstagramAssetsMatchStored, true);
  assert.equal(result.account.facebookPage.linkedPageMatchesInstagramAccount, true);
  assert.equal(result.account.facebookPage.tasks.hasManageOrCreateContent, true);
  assert.equal(result.connection.instagramAccountId, accountId);
  assert.deepEqual(result.token.authType, { status: 'AVAILABLE', value: 'user_access_token' });
  assert.deepEqual(result.token.profileId, { status: 'AVAILABLE', value: 'page-profile-1' });
  assert.deepEqual(result.token.tokenContext, { status: 'AVAILABLE', kind: 'PAGE_OR_IMPERSONATED', basis: 'profile_id' });
  assert.equal(requestUrl.includes('private-token'), true); // request is internal only; it is never returned or logged
  assert.equal(JSON.stringify(result).includes('private-token'), false);
  assert.equal(JSON.stringify(result).includes('nexion-app-secret'), false);
});

test('diagnostic reports missing scopes and mismatched app IDs without changing the connection', async () => {
  const result = await service(async () => response({ data: { is_valid: true, app_id: 'other-app', user_id: 'meta-user', scopes: ['instagram_basic'] } })).debugToken({ workspace, connectionId, selectedInstagramAccountId: accountId });
  assert.equal(result.token.appIdMatchesConfigured, false);
  assert.deepEqual(result.token.missingPermissions, ['instagram_content_publish', 'pages_read_engagement']);
  assert.deepEqual(result.connection.grantedPermissions, ['instagram_basic']);
});

test('invalid token diagnostic returns a sanitized failure and never exposes the token', async () => {
  const result = await service(async () => response({ data: { is_valid: false, app_id: 'nexion-app-id', scopes: [] } })).debugToken({ workspace, connectionId, selectedInstagramAccountId: accountId });
  assert.equal(result.token.isValid, false);
  assert.deepEqual(result.token.missingPermissions, ['instagram_basic', 'instagram_content_publish', 'pages_read_engagement']);
});

test('missing token context metadata is unavailable and is not treated as permission denial', async () => {
  const result = await service(async () => response({ data: { is_valid: true, app_id: 'nexion-app-id', scopes: ['instagram_basic', 'instagram_content_publish', 'pages_read_engagement'] } })).debugToken({ workspace, connectionId, selectedInstagramAccountId: accountId });
  assert.deepEqual(result.token.authType, { status: 'UNAVAILABLE', value: null, reasonCode: 'meta_auth_type_unavailable' });
  assert.deepEqual(result.token.profileId, { status: 'UNAVAILABLE', value: null, reasonCode: 'meta_profile_id_unavailable' });
  assert.deepEqual(result.token.tokenContext, { status: 'UNAVAILABLE', kind: null, reasonCode: 'token_context_not_exposed' });
  assert.equal(result.token.missingPermissions.includes('pages_read_engagement'), false);
});

test('diagnostic distinguishes unavailable Page checks from confirmed missing Page task access', async () => {
  const unavailable = createInstagramTokenDiagnosticService({ config, connectionModel: { findOne: () => query(connection) }, fetchImpl: async () => response({ data: { is_valid: true, app_id: 'nexion-app-id', scopes: ['instagram_basic', 'instagram_content_publish', 'pages_read_engagement'] } }), graphService: { listBusinesses: async () => [{ id: 'business-1' }], listBusinessInstagramAccounts: async () => [{ id: accountId }], listUserPages: async () => { throw Object.assign(new Error('not visible'), { providerCode: '200' }); } } });
  const unavailableResult = await unavailable.debugToken({ workspace, connectionId, selectedInstagramAccountId: accountId });
  assert.equal(unavailableResult.account.facebookPage.linkedPageMatchesInstagramAccount, null);
  assert.equal(unavailableResult.account.facebookPage.lookupStatus, 'UNAVAILABLE');
  assert.equal(unavailableResult.account.facebookPage.tasks.status, 'UNAVAILABLE');

  const noTask = createInstagramTokenDiagnosticService({ config, connectionModel: { findOne: () => query(connection) }, fetchImpl: async () => response({ data: { is_valid: true, app_id: 'nexion-app-id', scopes: ['instagram_basic', 'instagram_content_publish', 'pages_read_engagement'] } }), graphService: { listBusinesses: async () => [{ id: 'business-1' }], listBusinessInstagramAccounts: async () => [{ id: accountId }], listUserPages: async () => [{ id: 'page-1', name: 'Technova Hub', tasks: [], instagramAccountIds: [accountId] }], listBusinessPages: async () => [] } });
  const noTaskResult = await noTask.debugToken({ workspace, connectionId, selectedInstagramAccountId: accountId });
  assert.equal(noTaskResult.account.facebookPage.linkedPageMatchesInstagramAccount, true);
  assert.equal(noTaskResult.account.facebookPage.tasks.status, 'AVAILABLE');
  assert.equal(noTaskResult.account.facebookPage.tasks.hasManageOrCreateContent, false);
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
