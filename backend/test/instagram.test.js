import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import { readMetaConfig } from '../config/meta.js';
import { decryptToken, encryptToken } from '../utils/tokenEncryption.js';
import { createInstagramAuthorizationUrl, createInstagramOAuthService } from '../services/instagramOAuthService.js';
import { createInstagramGraphService, InstagramGraphError } from '../services/instagramGraphService.js';
import { createInstagramConnectionService } from '../services/instagramConnectionService.js';
import { createInstagramLifecycleService, verifyMetaSignedRequest } from '../services/instagramLifecycleService.js';
import { publishInstagramPublication, recoverStaleInstagramPublications, validateInstagramImageUrl, validateInstagramAccountPermission } from '../services/instagramPublishingService.js';

const key = Buffer.alloc(32, 7).toString('base64');
const config = { enabled: true, appId: 'app-id', appSecret: 'app-secret', graphApiVersion: 'v27.0', configId: 'config-id', redirectUri: 'https://api.example.test/api/instagram/oauth/callback', frontendUrl: 'https://app.example.test/', encryptionKey: Buffer.alloc(32, 7), secureCookie: true };
const response = (body, status = 200, headers = {}) => ({ ok: status >= 200 && status < 300, status, headers: { get: (name) => headers[name.toLowerCase()] || null }, text: async () => JSON.stringify(body) });
const serverSource = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');

test('Meta configuration validates Unified Login and never defaults the Graph version', () => {
  const parsed = readMetaConfig({ META_INSTAGRAM_ENABLED: 'true', META_APP_ID: 'id', META_APP_SECRET: 'secret', META_GRAPH_API_VERSION: 'v27.0', META_INSTAGRAM_CONFIG_ID: 'config', META_INSTAGRAM_REDIRECT_URI: config.redirectUri, FRONTEND_URL: config.frontendUrl, META_TOKEN_ENCRYPTION_KEY: key, NODE_ENV: 'test' });
  assert.equal(parsed.graphApiVersion, 'v27.0');
  assert.equal(parsed.configId, 'config');
  assert.throws(() => readMetaConfig({ META_INSTAGRAM_ENABLED: 'true', META_APP_ID: 'id', META_APP_SECRET: 'secret', META_GRAPH_API_VERSION: '', META_INSTAGRAM_CONFIG_ID: 'config', META_INSTAGRAM_REDIRECT_URI: config.redirectUri, FRONTEND_URL: config.frontendUrl, META_TOKEN_ENCRYPTION_KEY: key }), /META_GRAPH_API_VERSION/);
});

function signedRequest(userId, secret = 'app-secret') {
  const payload = Buffer.from(JSON.stringify({ algorithm: 'HMAC-SHA256', user_id: userId })).toString('base64url');
  const signature = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${signature}.${payload}`;
}

test('Meta lifecycle signed requests are verified with the app secret', async () => {
  const signed = await signedRequest('meta-user-1');
  assert.deepEqual(verifyMetaSignedRequest(signed, 'app-secret'), { userId: 'meta-user-1' });
  assert.throws(() => verifyMetaSignedRequest(signed, 'wrong-secret'), /Invalid Meta signed request/);
  assert.throws(() => verifyMetaSignedRequest('malformed', 'app-secret'), /Invalid Meta signed request/);
  assert.throws(() => verifyMetaSignedRequest(`${signed}.extra`, 'app-secret'), /Invalid Meta signed request/);
});

test('Instagram deauthorization revokes matching local credentials without touching publication history', async () => {
  let update;
  const lifecycle = createInstagramLifecycleService({
    config,
    connectionModel: { updateMany: async (filter, value) => { update = { filter, value }; return { modifiedCount: 2 }; } },
    deletionModel: {},
  });
  const result = await lifecycle.deauthorize(await signedRequest('meta-user-1'));
  assert.equal(result.affectedConnections, 2);
  assert.deepEqual(update.filter, { metaUserId: 'meta-user-1' });
  assert.equal(update.value.$set.status, 'DISCONNECTED');
  assert.ok(update.value.$unset.credentials);
  assert.ok(update.value.$unset.tokenMetadata);
});

test('Instagram data deletion returns an idempotent confirmation code and status', async () => {
  let created;
  let deletionUpdate;
  const deletionModel = {
    findOne: () => ({ lean: async () => null }),
    create: async (value) => { created = value; return value; },
  };
  const lifecycle = createInstagramLifecycleService({
    config,
    connectionModel: { updateMany: async (_filter, update) => { deletionUpdate = update; return { modifiedCount: 1 }; } },
    deletionModel,
    now: () => new Date('2026-12-30T00:00:00Z'),
  });
  const result = await lifecycle.requestDeletion(await signedRequest('meta-user-2'));
  assert.match(result.confirmationCode, /^[a-f0-9]{36}$/);
  assert.equal(created.status, 'COMPLETED');
  assert.equal(created.affectedConnections, 1);
  assert.equal(deletionUpdate.$set.status, 'DISCONNECTED');
  for (const field of ['credentials', 'tokenMetadata', 'pendingAccounts', 'metaUserId', 'instagramAccountId', 'instagramUsername', 'clientBusinessId', 'grantedPermissions']) assert.ok(deletionUpdate.$unset[field]);
});

test('duplicate Instagram deletion requests reuse the original confirmation code', async () => {
  const existing = { confirmationCode: 'b'.repeat(36), status: 'COMPLETED', affectedConnections: 1 };
  let writes = 0;
  const lifecycle = createInstagramLifecycleService({
    config,
    connectionModel: { updateMany: async () => { writes += 1; return { modifiedCount: 1 }; } },
    deletionModel: { findOne: () => ({ lean: async () => existing }) },
  });
  const result = await lifecycle.requestDeletion(signedRequest('meta-user-duplicate'));
  assert.deepEqual(result, existing);
  assert.equal(writes, 0);
});

test('missing Instagram deletion confirmation codes return no status', async () => {
  const lifecycle = createInstagramLifecycleService({ config, deletionModel: { findOne: () => ({ select: () => ({ lean: async () => null }) }) } });
  assert.equal(await lifecycle.status(), null);
  assert.equal(await lifecycle.status('not-a-confirmation-code'), null);
});

test('Meta lifecycle callbacks do not affect connections with a different metaUserId', async () => {
  let filter;
  const lifecycle = createInstagramLifecycleService({
    config,
    connectionModel: { updateMany: async (value) => { filter = value; return { modifiedCount: 0 }; } },
    deletionModel: {},
  });
  await lifecycle.deauthorize(signedRequest('meta-user-a'));
  assert.deepEqual(filter, { metaUserId: 'meta-user-a' });
});

test('Instagram lifecycle controller exposes Meta-compatible deletion responses without authentication', async () => {
  let body;
  const controller = (await import('../controllers/instagramController.js')).createInstagramController({
    config,
    connectionService: { start: async () => ({}) },
    lifecycleService: {
      deauthorize: async () => ({ affectedConnections: 1 }),
      requestDeletion: async () => ({ confirmationCode: 'a'.repeat(36), status: 'COMPLETED' }),
      status: async () => ({ confirmationCode: 'a'.repeat(36), status: 'COMPLETED', requestedAt: new Date(), completedAt: new Date() }),
    },
  });
  const responseFor = () => ({ status: () => ({ json: (value) => { body = value; } }), json: (value) => { body = value; } });
  await controller.dataDeletion({ body: { signed_request: 'verified-by-mock' } }, responseFor());
  assert.equal(body.confirmation_code, 'a'.repeat(36));
  assert.match(body.url, /\/api\/instagram\/data-deletion\/status\?code=/);
  await controller.dataDeletionStatus({ query: { code: 'a'.repeat(36) } }, responseFor());
  assert.equal(body.status, 'completed');
});

test('Unified Login authorization URL uses config_id and no legacy Instagram OAuth host', () => {
  const url = new URL(createInstagramAuthorizationUrl(config, 'state-value'));
  assert.equal(url.origin, 'https://www.facebook.com');
  assert.equal(url.pathname, '/dialog/oauth');
  assert.equal(url.searchParams.get('config_id'), 'config-id');
  assert.equal(url.searchParams.get('state'), 'state-value');
  assert.equal(url.searchParams.has('scope'), false);
  assert.equal(url.searchParams.get('redirect_uri'), config.redirectUri);
});

test('Instagram OAuth uses a state-bound browser cookie and cross-origin credentialed start', async () => {
  let cookie;
  let response;
  const controller = (await import('../controllers/instagramController.js')).createInstagramController({
    config,
    connectionService: { start: async () => ({ authorizationUrl: 'https://www.facebook.com/dialog/oauth?state=redacted', browser: 'browser-binding' }) },
  });
  await controller.start({ user: { _id: 'user-id' }, workspace: { workspace: { _id: 'workspace-id' } } }, {
    cookie: (name, value, options) => { cookie = { name, value, options }; return { json: (body) => { response = body; } }; },
  });
  assert.equal(cookie.name, '__Host-technovahub-instagram');
  assert.equal(cookie.value, 'browser-binding');
  assert.deepEqual(cookie.options, { httpOnly: true, secure: true, sameSite: 'none', path: '/', maxAge: 10 * 60_000 });
  assert.equal(response.authorizationUrl.startsWith('https://www.facebook.com/'), true);
});

test('Instagram OAuth CORS allows credentials only for the configured frontend origin', () => {
  assert.match(serverSource, /app\.use\('\/api\/instagram', cors\(\{ origin: \[clientOrigin\], credentials: true \}\)\)/);
});

test('OAuth state is hashed, bound to workspace and claimed once', async () => {
  let created; let claimFilter;
  const stateModel = {
    create: async (value) => { created = value; return value; },
    findOneAndUpdate: (filter) => { claimFilter = filter; return { lean: async () => ({ workspace: 'workspace-id', initiatedBy: 'user-id' }) }; },
  };
  const service = createInstagramOAuthService({ config, stateModel, fetchImpl: async () => response({}) });
  const started = await service.start({ userId: 'user-id', workspaceId: 'workspace-id' });
  assert.notEqual(created.stateHash, new URL(started.authorizationUrl).searchParams.get('state'));
  assert.equal(created.workspace, 'workspace-id');
  assert.equal(created.initiatedBy, 'user-id');
  const claimed = await service.claim({ state: new URL(started.authorizationUrl).searchParams.get('state'), browser: started.browser });
  assert.equal(claimed.workspace, 'workspace-id');
  assert.ok(claimFilter.consumedAt.$exists === false);
  assert.ok(claimFilter.expiresAt.$gt instanceof Date);
});

test('Unified Login Graph calls use supported identity fields without account_type', async () => {
  const calls = [];
  const graph = createInstagramGraphService({ config, fetchImpl: async (url, options) => { calls.push({ url: String(url), options }); return response({ data: [{ id: 'ig-1', username: 'testusert01' }] }); } });
  const accounts = await graph.listAssignedAccounts('token-value');
  assert.deepEqual(accounts[0], { id: 'ig-1', username: 'testusert01', accountType: 'UNKNOWN' });
  assert.match(calls[0].url, /^https:\/\/graph\.facebook\.com\/v27\.0\/me\/assigned_instagram_accounts/);
  assert.equal(new URL(calls[0].url).search, '');
  assert.equal(calls[0].url.includes('account_type'), false);
  assert.equal(calls[0].options.headers.Authorization, 'Bearer token-value');
  assert.equal(calls[0].url.includes('instagram.com'), false);
});

test('Business Portfolio fallback reads owned Instagram assets and stores the IG user ID', async () => {
  const calls = [];
  const graph = createInstagramGraphService({ config, fetchImpl: async (url, options) => {
    calls.push({ url: String(url), options });
    return response({ data: [{ id: 'asset-id', ig_user_id: 'ig-user-id', ig_username: 'owned-account' }] });
  } });
  const accounts = await graph.listBusinessInstagramAccounts('token-value', '2065160907521932');
  assert.deepEqual(accounts, [{ id: 'ig-user-id', username: 'owned-account', accountType: 'UNKNOWN' }]);
  assert.equal(new URL(calls[0].url).href, 'https://graph.facebook.com/v27.0/2065160907521932/owned_instagram_assets');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer token-value');
  assert.equal(calls[0].url.includes('/instagram_accounts'), false);
});

test('Business Portfolio fallback ignores assets without an ig_user_id', async () => {
  const graph = createInstagramGraphService({ config, fetchImpl: async () => response({ data: [{ id: 'asset-only', ig_username: 'not-selectable' }, { id: 'asset-id', ig_user_id: 'ig-user-id', ig_username: 'selectable' }] }) });
  const accounts = await graph.listBusinessInstagramAccounts('token-value', '2065160907521932');
  assert.deepEqual(accounts, [{ id: 'ig-user-id', username: 'selectable', accountType: 'UNKNOWN' }]);
});

test('Instagram account verification records provider error 100 against the discovered IG user node', async () => {
  const calls = [];
  const graph = createInstagramGraphService({ config, fetchImpl: async (url, options) => {
    calls.push({ url: String(url), options });
    return response({ error: { code: 100, message: 'Unsupported get request.' } }, 400);
  } });
  await assert.rejects(
    () => graph.getAccount('oauth-user-token', '17841415324549366'),
    (error) => error instanceof InstagramGraphError && error.providerCode === '100' && error.httpStatus === 400,
  );
  const requestUrl = new URL(calls[0].url);
  assert.equal(requestUrl.href, 'https://graph.facebook.com/v27.0/17841415324549366?fields=id%2Cusername');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer oauth-user-token');
  assert.equal(requestUrl.searchParams.get('fields'), 'id,username');
});

test('Instagram Graph diagnostics retain Meta subcode, type and fbtrace ID without exposing the token', async () => {
  const logs = [];
  const graph = createInstagramGraphService({ config, logger: { warn: (_message, details) => logs.push(details) }, fetchImpl: async () => response({ error: { code: 10, error_subcode: 2207051, type: 'OAuthException', message: 'Application does not have permission for this action', fbtrace_id: 'trace-123' } }, 400) });
  await assert.rejects(() => graph.createMediaContainer('secret-token-value', '17841415324549366', { imageUrl: 'https://cdn.example.test/image.jpg', caption: 'Test' }), (error) => {
    assert.equal(error.providerCode, '10');
    assert.equal(error.providerSubcode, '2207051');
    assert.equal(error.providerType, 'OAuthException');
    assert.equal(error.fbtraceId, 'trace-123');
    return true;
  });
  assert.equal(logs[0].operation, 'create_media_container');
  assert.equal(logs[0].endpoint, 'https://graph.facebook.com/v27.0/17841415324549366/media');
  assert.equal(logs[0].providerSubcode, '2207051');
  assert.equal(logs[0].providerType, 'OAuthException');
  assert.equal(logs[0].fbtraceId, 'trace-123');
  assert.equal(JSON.stringify(logs).includes('secret-token-value'), false);
});

test('Instagram account permission validation accepts matching granular targets', () => {
  const result = validateInstagramAccountPermission({
    scopes: ['instagram_basic', 'instagram_content_publish'],
    granular_scopes: [
      { scope: 'instagram_basic', target_ids: ['17841415324549366'] },
      { scope: 'instagram_content_publish', target_ids: ['17841415324549366'] },
    ],
  }, '17841415324549366');
  assert.equal(result.allowed, true);
  assert.equal(result.checks.instagram_content_publish.status, 'AVAILABLE');
});

test('Instagram account permission validation rejects a target belonging to another account', () => {
  assert.throws(
    () => validateInstagramAccountPermission({
      scopes: ['instagram_basic', 'instagram_content_publish'],
      granular_scopes: [
        { scope: 'instagram_basic', target_ids: ['17841480523243864'] },
        { scope: 'instagram_content_publish', target_ids: ['17841480523243864'] },
      ],
    }, '17841415324549366'),
    (error) => {
      assert.equal(error.code, 'INSTAGRAM_ACCOUNT_PERMISSION_MISMATCH');
      assert.equal(error.permission, 'instagram_content_publish');
      assert.equal(error.instagramAccountId, '17841415324549366');
      assert.deepEqual(error.permissionTargets, ['17841480523243864']);
      assert.match(error.message, /17841415324549366/);
      assert.match(error.message, /17841480523243864/);
      return true;
    },
  );
});

test('Instagram account permission validation does not reject valid scopes when granular targets are unavailable', () => {
  const result = validateInstagramAccountPermission({
    scopes: ['instagram_basic', 'instagram_content_publish'],
  }, '17841415324549366');
  assert.equal(result.allowed, true);
  assert.equal(result.checks.instagram_content_publish.status, 'UNAVAILABLE');
  assert.equal(result.checks.instagram_basic.status, 'UNAVAILABLE');
});

test('Instagram publishing blocks before /media when account permission targets mismatch', async () => {
  let claim = true;
  let mediaCalls = 0;
  const publication = { _id: 'publication-id', workspace: 'workspace-id', instagramConnection: 'connection-id', mediaUrl: 'https://cdn.example.test/image.jpg', caption: 'Hello', status: 'PROCESSING', providerContainerId: null };
  const model = {
    findOneAndUpdate: () => ({ lean: async () => { if (!claim) return null; claim = false; return publication; } }),
    updateOne: async (_filter, update) => { assert.equal(update.$set.status, 'FAILED'); return { matchedCount: 1 }; },
  };
  const graph = {
    debugToken: async () => ({ scopes: ['instagram_basic', 'instagram_content_publish'], granular_scopes: [{ scope: 'instagram_content_publish', target_ids: ['17841480523243864'] }] }),
    publishingLimit: async () => { throw new Error('publishing limit must not run'); },
    createMediaContainer: async () => { mediaCalls += 1; return { id: 'container-id' }; },
  };
  const connectionService = { graphService: graph, access: async (_workspace, _connection, operation) => operation({ connection: { instagramAccountId: '17841415324549366' }, token: 'token' }) };
  const result = await publishInstagramPublication({ publicationId: 'publication-id', workspaceId: 'workspace-id', connectionService, publicationModel: model, fetchImpl: async () => response({}, 200, { 'content-type': 'image/jpeg' }), lookupImpl: async () => [{ address: '93.184.216.34' }], now: () => new Date('2026-12-21T10:00:00Z'), sleep: async () => {} });
  assert.equal(result.status, 'FAILED');
  assert.equal(result.reasonCode, 'INSTAGRAM_ACCOUNT_PERMISSION_MISMATCH');
  assert.equal(mediaCalls, 0);
  assert.equal(result.error.instagramAccountId, '17841415324549366');
});

test('Instagram discovery falls back to authorized Business portfolio assets without accepting client-supplied IDs', async () => {
  let created;
  const service = createInstagramConnectionService({
    config,
    oauthService: { claim: async () => ({ workspace: 'workspace-id', initiatedBy: 'user-id' }), exchangeCode: async () => ({ accessToken: 'token-value', tokenType: 'Bearer', raw: { scope: 'instagram_basic instagram_content_publish' } }) },
    graphService: {
      listAssignedAccounts: async () => [],
      listBusinesses: async () => [{ id: 'business-1' }],
      listBusinessInstagramAccounts: async (_token, businessId) => businessId === 'business-1' ? [{ id: 'ig-authorized', username: 'authorized' }] : [{ id: 'ig-unexpected', username: 'unexpected' }],
      getAccount: async (_token, accountId) => ({ id: accountId, username: 'authorized' }),
      getMe: async () => ({ id: 'meta-user', client_business_id: 'business-1' }),
    },
    connectionModel: {
      findOne: () => ({ select: () => ({ lean: async () => null }) }),
      create: async (value) => { created = value; return { ...value, _id: 'connection-id' }; },
    },
  });
  const result = await service.callback({ state: 'state', browser: 'browser', code: 'code' });
  assert.equal(result.result, 'connected');
  assert.equal(created.instagramAccountId, 'ig-authorized');
  assert.notEqual(created.instagramAccountId, 'ig-unexpected');
  assert.equal(created.workspace, 'workspace-id');
  assert.equal(created.metaUserId, 'meta-user');
  assert.equal(created.clientBusinessId, 'business-1');
  assert.deepEqual(created.grantedPermissions, ['instagram_basic', 'instagram_content_publish']);
  assert.equal(created.credentials.tokenType, 'Bearer');
});

test('Instagram account selection preserves metaUserId from the initial OAuth connection', async () => {
  let update;
  const pending = {
    _id: 'connection-id', workspace: 'workspace-id', status: 'PENDING_SELECTION', metaUserId: 'meta-user-select',
    pendingAccounts: [{ id: 'ig-1', username: 'pending' }],
    credentials: { accessToken: encryptToken('token-value', config.encryptionKey, 'instagram:workspace-id:connection-id:access') },
  };
  const service = createInstagramConnectionService({
    config,
    connectionModel: {
      findOne: () => ({ select: () => ({ lean: async () => pending }) }),
      findOneAndUpdate: (_filter, value) => { update = value; return { lean: async () => ({ ...pending, ...value.$set }) }; },
    },
    oauthService: {},
    graphService: { getAccount: async () => { throw new Error('selection must use the pending discovery result'); } },
  });
  const result = await service.select({ workspace: 'workspace-id', userId: 'user-id', connectionId: 'connection-id', accountId: 'ig-1' });
  assert.equal(result.status, 'CONNECTED');
  assert.equal(result.metaUserId, undefined);
  assert.equal(update.$set.metaUserId, 'meta-user-select');
});

test('Instagram account selection loads both returned accounts and accepts the second account', async () => {
  let selectFields;
  let updateFilter;
  let findCount = 0;
  const pending = {
    _id: 'connection-id', workspace: 'workspace-id', connectedBy: 'user-id', status: 'PENDING_SELECTION',
    pendingAccounts: [
      { id: '17841415324549366', username: 'testusert01' },
      { id: '17841480523243864', username: 'technovahub_official' },
    ],
    credentials: { accessToken: encryptToken('token-value', config.encryptionKey, 'instagram:workspace-id:connection-id:access') },
  };
  const service = createInstagramConnectionService({
    config,
    connectionModel: {
      findOne: (filter) => ({
        select: (fields) => {
          if (findCount++ === 0) { selectFields = { filter, fields }; return { lean: async () => pending }; }
          return { lean: async () => null };
        },
      }),
      findOneAndUpdate: (filter, value) => { updateFilter = filter; return { lean: async () => ({ ...pending, ...value.$set }) }; },
    },
    oauthService: {},
    graphService: { getAccount: async () => { throw new Error('selection must use the pending discovery result'); } },
  });
  const result = await service.select({ workspace: 'workspace-id', userId: 'user-id', connectionId: 'connection-id', accountId: '17841480523243864' });
  assert.equal(result.instagramAccountId, '17841480523243864');
  assert.match(selectFields.fields, /\+pendingAccounts/);
  assert.equal(selectFields.filter.connectedBy, 'user-id');
  assert.equal(updateFilter.connectedBy, 'user-id');
});

test('Instagram account selection accepts either Business Portfolio ig_user_id without a direct Graph lookup', async () => {
  for (const selectedId of ['17841415324549366', '17841480523243864']) {
    let update;
    let graphCalls = 0;
    const accounts = [
      { id: '17841415324549366', username: 'testusert01' },
      { id: '17841480523243864', username: 'technovahub_official' },
    ];
    const pending = {
      _id: `connection-${selectedId}`,
      workspace: 'workspace-id',
      connectedBy: 'user-id',
      status: 'PENDING_SELECTION',
      pendingAccounts: accounts,
      credentials: { accessToken: encryptToken('token-value', config.encryptionKey, `instagram:workspace-id:connection-${selectedId}:access`) },
    };
    const service = createInstagramConnectionService({
      config,
      connectionModel: {
        findOne: (filter) => ({
          select: () => ({ lean: async () => filter.instagramAccountId ? null : pending }),
        }),
        findOneAndUpdate: (_filter, value) => { update = value; return { lean: async () => ({ ...pending, ...value.$set }) }; },
      },
      oauthService: {},
      graphService: { getAccount: async () => { graphCalls += 1; throw new Error('direct account lookup must not run'); } },
    });
    const result = await service.select({ workspace: 'workspace-id', userId: 'user-id', connectionId: pending._id, accountId: selectedId });
    assert.equal(result.instagramAccountId, selectedId);
    assert.equal(result.instagramUsername, accounts.find((account) => account.id === selectedId).username);
    assert.equal(update.$set.instagramAccountId, selectedId);
    assert.equal(graphCalls, 0);
  }
});

test('Instagram account selection rejects a pending authorization from another workspace or user', async () => {
  let graphCalls = 0;
  let lookup;
  const service = createInstagramConnectionService({
    config,
    connectionModel: {
      findOne: (filter) => { lookup = filter; return { select: () => ({ lean: async () => null }) }; },
    },
    oauthService: {},
    graphService: { getAccount: async () => { graphCalls += 1; return { id: 'ig-1' }; } },
  });
  assert.equal(await service.select({ workspace: 'workspace-b', userId: 'user-b', connectionId: 'connection-a', accountId: 'ig-1' }), null);
  assert.equal(lookup.workspace, 'workspace-b');
  assert.equal(lookup.connectedBy, 'user-b');
  assert.equal(graphCalls, 0);
});

test('A new multi-account OAuth attempt refreshes the initiating user pending authorization', async () => {
  let update;
  const pending = { _id: 'pending-id', status: 'PENDING_SELECTION' };
  const service = createInstagramConnectionService({
    config,
    oauthService: { claim: async () => ({ workspace: 'workspace-id', initiatedBy: 'user-id' }), exchangeCode: async () => ({ accessToken: 'token-value', tokenType: 'Bearer', raw: {} }) },
    graphService: {
      listAssignedAccounts: async () => [{ id: 'ig-1', username: 'first' }, { id: 'ig-2', username: 'second' }],
      getMe: async () => ({ id: 'meta-user' }),
    },
    connectionModel: {
      findOne: (filter) => {
        assert.deepEqual(filter, { workspace: 'workspace-id', connectedBy: 'user-id', status: 'PENDING_SELECTION' });
        return { select: () => ({ lean: async () => pending }) };
      },
      findOneAndUpdate: (filter, value) => { update = { filter, value }; return { select: () => ({ lean: async () => ({ ...pending, ...value.$set }) }) }; },
      updateMany: async () => ({ modifiedCount: 0 }),
    },
  });
  const result = await service.callback({ state: 'state', browser: 'browser', code: 'code' });
  assert.equal(result.result, 'select_account');
  assert.equal(update.filter._id, 'pending-id');
  assert.deepEqual(update.value.$set.pendingAccounts.map((item) => item.id), ['ig-1', 'ig-2']);
});

test('A disconnected connection is not reused as stale pending selection during reconnect', async () => {
  let findCalls = 0;
  let disconnected;
  let created;
  const old = { _id: 'old-id', workspace: 'workspace-id', status: 'DISCONNECTED', credentials: null };
  const service = createInstagramConnectionService({
    config,
    oauthService: { claim: async () => ({ workspace: 'workspace-id', initiatedBy: 'user-id' }), exchangeCode: async () => ({ accessToken: 'token-value', tokenType: 'Bearer', raw: {} }) },
    graphService: { listAssignedAccounts: async () => [{ id: 'ig-1' }, { id: 'ig-2' }], getMe: async () => ({ id: 'meta-user' }) },
    connectionModel: {
      findOne: () => ({ select: () => ({ lean: async () => findCalls++ === 0 ? old : null }) }),
      updateOne: async (filter, value) => { disconnected = { filter, value }; },
      create: async (value) => { created = value; return { ...value, _id: 'new-id' }; },
    },
  });
  assert.equal(await service.disconnect({ workspace: 'workspace-id', connectionId: 'old-id' }), true);
  const result = await service.callback({ state: 'state', browser: 'browser', code: 'code' });
  assert.equal(result.result, 'select_account');
  assert.equal(disconnected.filter._id, 'old-id');
  assert.equal(created.workspace, 'workspace-id');
  assert.equal(created.status, 'PENDING_SELECTION');
});

test('Selecting an account with a disconnected historical row reuses that row and re-encrypts credentials', async () => {
  const pendingId = 'pending-id';
  const historicalId = 'historical-id';
  const pending = {
    _id: pendingId, workspace: 'workspace-id', connectedBy: 'user-id', status: 'PENDING_SELECTION',
    pendingAccounts: [{ id: 'ig-1', username: 'account' }],
    credentials: { accessToken: encryptToken('token-value', config.encryptionKey, `instagram:workspace-id:${pendingId}:access`), tokenType: 'Bearer', expiresAt: null },
  };
  const historical = { _id: historicalId, workspace: 'workspace-id', instagramAccountId: 'ig-1', status: 'DISCONNECTED', connectedBy: 'old-user' };
  let reused;
  let fenced;
  const service = createInstagramConnectionService({
    config,
    connectionModel: {
      findOne: (filter) => ({
        select: () => ({ lean: async () => filter.instagramAccountId ? historical : pending }),
      }),
      findOneAndUpdate: (filter, value) => { reused = { filter, value }; return { lean: async () => ({ ...historical, ...value.$set }) }; },
      updateOne: async (filter, value) => { fenced = { filter, value }; },
    },
    oauthService: {},
    graphService: { getAccount: async () => ({ id: 'ig-1', username: 'account', accountType: 'UNKNOWN' }) },
  });
  const result = await service.select({ workspace: 'workspace-id', userId: 'user-id', connectionId: pendingId, accountId: 'ig-1' });
  assert.equal(result.instagramAccountId, 'ig-1');
  assert.equal(reused.filter._id, historicalId);
  assert.equal(reused.value.$set.credentials.accessToken !== pending.credentials.accessToken, true);
  assert.equal(decryptToken(reused.value.$set.credentials.accessToken, config.encryptionKey, `instagram:workspace-id:${historicalId}:access`), 'token-value');
  assert.equal(fenced.filter._id, pendingId);
});

test('Selecting an account with another pending row for the same user reuses the pending row', async () => {
  const current = { _id: 'current-id', workspace: 'workspace-id', connectedBy: 'user-id', status: 'PENDING_SELECTION', pendingAccounts: [{ id: 'ig-1' }], credentials: { accessToken: encryptToken('token', config.encryptionKey, 'instagram:workspace-id:current-id:access') } };
  const existing = { _id: 'existing-id', workspace: 'workspace-id', connectedBy: 'user-id', instagramAccountId: 'ig-1', status: 'PENDING_SELECTION' };
  let targetUpdate;
  const service = createInstagramConnectionService({
    config,
    connectionModel: {
      findOne: (filter) => ({ select: () => ({ lean: async () => filter.instagramAccountId ? existing : current }) }),
      findOneAndUpdate: (filter, value) => { targetUpdate = { filter, value }; return { lean: async () => ({ ...existing, ...value.$set }) }; },
      updateOne: async () => {},
    },
    oauthService: {},
    graphService: { getAccount: async () => ({ id: 'ig-1', username: 'account' }) },
  });
  const result = await service.select({ workspace: 'workspace-id', userId: 'user-id', connectionId: 'current-id', accountId: 'ig-1' });
  assert.equal(result.connectionId, 'existing-id');
  assert.equal(targetUpdate.filter._id, 'existing-id');
  assert.equal(targetUpdate.value.$set.status, 'CONNECTED');
});

test('Concurrent duplicate selection returns the connected winner instead of weakening the unique index', async () => {
  const current = { _id: 'current-id', workspace: 'workspace-id', connectedBy: 'user-id', status: 'PENDING_SELECTION', pendingAccounts: [{ id: 'ig-1' }], credentials: { accessToken: encryptToken('token', config.encryptionKey, 'instagram:workspace-id:current-id:access') } };
  const winner = { _id: 'winner-id', workspace: 'workspace-id', instagramAccountId: 'ig-1', status: 'CONNECTED', instagramUsername: 'account' };
  let findCount = 0;
  let fenced;
  const duplicate = Object.assign(new Error('duplicate key'), { code: 11000 });
  const service = createInstagramConnectionService({
    config,
    connectionModel: {
      findOne: (filter) => ({
        select: () => ({ lean: async () => {
          if (!filter.instagramAccountId) return current;
          return findCount++ === 0 ? null : winner;
        } }),
        lean: async () => {
          if (!filter.instagramAccountId) return current;
          return findCount++ === 0 ? null : winner;
        },
      }),
      findOneAndUpdate: () => ({ lean: async () => { throw duplicate; } }),
      updateOne: async (filter, value) => { fenced = { filter, value }; },
    },
    oauthService: {},
    graphService: { getAccount: async () => ({ id: 'ig-1', username: 'account' }) },
  });
  const result = await service.select({ workspace: 'workspace-id', userId: 'user-id', connectionId: 'current-id', accountId: 'ig-1' });
  assert.equal(result.connectionId, 'winner-id');
  assert.equal(fenced.filter._id, 'current-id');
});

test('Selecting a different account succeeds when another workspace account is already connected', async () => {
  const current = { _id: 'pending-id', workspace: 'workspace-id', connectedBy: 'user-id', status: 'PENDING_SELECTION', pendingAccounts: [{ id: 'ig-new' }], credentials: { accessToken: encryptToken('token', config.encryptionKey, 'instagram:workspace-id:pending-id:access') } };
  let selectedId;
  const service = createInstagramConnectionService({
    config,
    connectionModel: {
      findOne: (filter) => ({ select: () => ({ lean: async () => filter.instagramAccountId ? null : current }) }),
      findOneAndUpdate: (_filter, value) => { selectedId = value.$set.instagramAccountId; return { lean: async () => ({ ...current, ...value.$set }) }; },
      updateMany: async () => ({ modifiedCount: 0 }),
    },
    oauthService: {},
    graphService: { getAccount: async () => ({ id: 'ig-new', username: 'new-account' }) },
  });
  const result = await service.select({ workspace: 'workspace-id', userId: 'user-id', connectionId: 'pending-id', accountId: 'ig-new' });
  assert.equal(result.instagramAccountId, 'ig-new');
  assert.equal(selectedId, 'ig-new');
});

test('Instagram discovery reports account_unavailable when user and Business portfolio edges are empty', async () => {
  const service = createInstagramConnectionService({
    config,
    oauthService: { claim: async () => ({ workspace: 'workspace-id', initiatedBy: 'user-id' }), exchangeCode: async () => ({ accessToken: 'token-value', raw: {} }) },
    graphService: { listAssignedAccounts: async () => [], listBusinesses: async () => [], listBusinessInstagramAccounts: async () => [] },
    connectionModel: {},
  });
  const result = await service.callback({ state: 'state', browser: 'browser', code: 'code' });
  assert.deepEqual(result, { result: 'account_unavailable', consumed: true });
});

test('Instagram discovery treats the Business Portfolio error 100 as an optional lookup failure', async () => {
  const error = new InstagramGraphError("Unsupported get request. Object with ID '2065160907521932' does not exist, cannot be loaded due to missing permissions, or does not support this operation.", { providerCode: '100', httpStatus: 400 });
  const logs = [];
  const service = createInstagramConnectionService({
    config,
    logger: { warn: (message, details) => { logs.push({ message, details }); }, info: () => {} },
    oauthService: { claim: async () => ({ workspace: 'workspace-id', initiatedBy: 'user-id' }), exchangeCode: async () => ({ accessToken: 'token-value', raw: {} }) },
    graphService: { listAssignedAccounts: async () => [], listBusinesses: async () => [{ id: '2065160907521932' }], listBusinessInstagramAccounts: async () => { throw error; } },
    connectionModel: {},
  });
  const result = await service.callback({ state: 'state', browser: 'browser', code: 'code' });
  assert.equal(result.result, 'account_unavailable');
  assert.equal(result.consumed, true);
  const logged = logs.find((entry) => entry.details?.providerCode === '100');
  assert.ok(logged);
  assert.equal(logged.details.httpStatus, 400);
  assert.match(logged.details.providerMessage, /Unsupported get request/);
});

test('A failed Business Portfolio lookup does not hide an account returned by another portfolio', async () => {
  let created;
  const portfolioError = new InstagramGraphError('Portfolio is not available to this token.', { providerCode: '100', httpStatus: 400 });
  const service = createInstagramConnectionService({
    config,
    logger: { warn: () => {}, info: () => {} },
    oauthService: { claim: async () => ({ workspace: 'workspace-id', initiatedBy: 'user-id' }), exchangeCode: async () => ({ accessToken: 'token-value', tokenType: 'Bearer', raw: {} }) },
    graphService: {
      listAssignedAccounts: async () => [],
      listBusinesses: async () => [{ id: 'unavailable-business' }, { id: 'available-business' }],
      listBusinessInstagramAccounts: async (_token, businessId) => {
        if (businessId === 'unavailable-business') throw portfolioError;
        return [{ id: 'ig-authorized', username: 'authorized' }];
      },
      getAccount: async (_token, accountId) => ({ id: accountId, username: 'authorized' }),
      getMe: async () => ({ id: 'meta-user' }),
    },
    connectionModel: {
      findOne: () => ({ select: () => ({ lean: async () => null }) }),
      create: async (value) => { created = value; return { ...value, _id: 'connection-id' }; },
    },
  });
  const result = await service.callback({ state: 'state', browser: 'browser', code: 'code' });
  assert.equal(result.result, 'connected');
  assert.equal(created.instagramAccountId, 'ig-authorized');
});

test('Unified Login account verification accepts an identity response without account_type', async () => {
  const calls = [];
  const graph = createInstagramGraphService({ config, fetchImpl: async (url, options) => {
    calls.push({ url: String(url), options });
    return response({ id: 'ig-1', username: 'testusert01' });
  } });
  const account = await graph.getAccount('token-value', 'ig-1');
  assert.deepEqual(account, { id: 'ig-1', username: 'testusert01', accountType: 'UNKNOWN' });
  assert.equal(new URL(calls[0].url).searchParams.get('fields'), 'id,username');
  assert.equal(calls[0].url.includes('account_type'), false);
});

test('Instagram getMe requests the user ID and available client Business ID', async () => {
  const calls = [];
  const graph = createInstagramGraphService({ config, fetchImpl: async (url, options) => {
    calls.push({ url: String(url), options });
    return response({ id: 'meta-user-id' });
  } });
  const result = await graph.getMe('token-value');
  assert.deepEqual(result, { id: 'meta-user-id' });
  assert.equal(new URL(calls[0].url).searchParams.get('fields'), 'id,client_business_id');
});

test('connection verification preserves a previously stored account type when Unified Login omits it', async () => {
  const connection = {
    _id: 'connection-id', workspace: 'workspace-id', status: 'CONNECTED', instagramAccountId: 'ig-1',
    instagramUsername: 'old-name', accountType: 'BUSINESS',
    credentials: { accessToken: encryptToken('token-value', config.encryptionKey, 'instagram:workspace-id:connection-id:access') },
  };
  let update;
  const connectionModel = {
    findOne: () => ({ select: () => ({ lean: async () => connection }) }),
    updateOne: async (_filter, value) => { update = value; return { matchedCount: 1 }; },
  };
  const service = createInstagramConnectionService({
    config,
    connectionModel,
    oauthService: {},
    graphService: { getAccount: async () => { throw new Error('connected verification must use stored discovery identity'); } },
  });
  const result = await service.verify({ workspace: 'workspace-id', connectionId: 'connection-id' });
  assert.deepEqual(result, { id: 'ig-1', username: 'old-name', accountType: 'BUSINESS' });
  assert.equal(update.$set.instagramUsername, 'old-name');
  assert.equal(Object.hasOwn(update.$set, 'accountType'), false);
});

test('Instagram disconnect completes locally when the stored access token cannot be decrypted', async () => {
  let update;
  let revokeCalls = 0;
  const service = createInstagramConnectionService({
    config,
    oauthService: {},
    graphService: { revoke: async () => { revokeCalls += 1; } },
    connectionModel: {
      findOne: () => ({ select: () => ({ lean: async () => ({ _id: 'connection-id', workspace: 'workspace-id', credentials: { accessToken: 'not-a-valid-aes-gcm-envelope' } }) }) }),
      updateOne: async (filter, value) => { update = { filter, value }; return { matchedCount: 1 }; },
    },
  });
  assert.equal(await service.disconnect({ workspace: 'workspace-id', connectionId: 'connection-id' }), true);
  assert.equal(revokeCalls, 0);
  assert.deepEqual(update.filter, { _id: 'connection-id', workspace: 'workspace-id' });
  assert.equal(update.value.$set.status, 'DISCONNECTED');
  assert.ok(update.value.$unset.credentials);
});

test('Unified Login Graph publication requests use form encoding', async () => {
  const calls = [];
  const graph = createInstagramGraphService({ config, fetchImpl: async (url, options) => { calls.push({ url: String(url), options }); return response({ id: 'container-1' }); } });
  await graph.createMediaContainer('token-value', 'ig-1', { imageUrl: 'https://cdn.example.test/image.jpg', caption: 'Hello' });
  assert.equal(calls[0].options.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.match(calls[0].options.body, /image_url=https%3A%2F%2Fcdn\.example\.test%2Fimage\.jpg/);
  assert.match(calls[0].options.body, /caption=Hello/);
});

test('Instagram token encryption uses authenticated context and rejects the wrong context', () => {
  const encrypted = encryptToken('token-value', Buffer.alloc(32, 7), 'instagram:workspace:connection:access');
  assert.equal(decryptToken(encrypted, Buffer.alloc(32, 7), 'instagram:workspace:connection:access'), 'token-value');
  assert.throws(() => decryptToken(encrypted, Buffer.alloc(32, 7), 'instagram:other-workspace:connection:access'));
});

test('Instagram image policy rejects local URLs and accepts only public HTTPS URLs before probing', async () => {
  assert.equal(await validateInstagramImageUrl('https://cdn.example.test/image.jpg', { probe: false }), 'https://cdn.example.test/image.jpg');
  await assert.rejects(() => validateInstagramImageUrl('http://cdn.example.test/image.jpg', { probe: false }), /public HTTPS/);
  await assert.rejects(() => validateInstagramImageUrl('https://127.0.0.1/image.jpg', { probe: false }), /Private and local/);
  await assert.rejects(() => validateInstagramImageUrl('https://user:password@cdn.example.test/image.jpg', { probe: false }), /public HTTPS/);
});

test('stale publication recovery is workspace-scoped and requeues only successfully fenced rows', async () => {
  const updates = []; const jobs = [];
  const model = {
    find: () => ({ select: () => ({ limit: () => ({ lean: async () => [{ _id: 'publication-id', workspace: 'workspace-id' }] }) }) }),
    updateOne: async (filter) => { updates.push(filter); return { modifiedCount: 1 }; },
  };
  const result = await recoverStaleInstagramPublications({ publicationModel: model, enqueue: async (job) => jobs.push(job), now: () => new Date('2026-12-21T10:00:00Z') });
  assert.equal(result.recovered, 1);
  assert.equal(String(updates[0].workspace), 'workspace-id');
  assert.equal(jobs[0].workspace, 'workspace-id');
  assert.equal(jobs[0].publicationId, 'publication-id');
});

test('Instagram publication creates a container, checks it, publishes once, and fences terminal persistence', async () => {
  const calls = []; const accountIds = []; let claim = true;
  const publication = { _id: 'publication-id', workspace: 'workspace-id', instagramConnection: 'connection-id', mediaUrl: 'https://cdn.example.test/image.jpg', caption: 'Hello', status: 'PROCESSING', providerContainerId: null };
  const model = {
    findOneAndUpdate: (_filter, update) => { calls.push({ kind: 'claim_or_complete', update }); return { lean: async () => { if (claim) { claim = false; return publication; } return { ...publication, status: 'PUBLISHED', instagramMediaId: 'media-id' }; } }; },
    updateOne: (filter, update) => { calls.push({ kind: 'step', filter, update }); return Promise.resolve({ matchedCount: 1 }); },
  };
  const graph = {
    publishingLimit: async (_token, accountId) => { accountIds.push(accountId); return { data: { quota_usage: 0 } }; },
    createMediaContainer: async (_token, accountId) => { accountIds.push(accountId); return { id: 'container-id' }; },
    containerStatus: async () => 'FINISHED',
    publishContainer: async (_token, accountId) => { accountIds.push(accountId); return { id: 'media-id' }; },
  };
  const connectionService = { graphService: graph, access: async (_workspace, _connection, operation) => operation({ connection: { instagramAccountId: 'ig-id' }, token: 'token' }) };
  const result = await publishInstagramPublication({ publicationId: 'publication-id', workspaceId: 'workspace-id', connectionService, publicationModel: model, fetchImpl: async () => response({}, 200, { 'content-type': 'image/jpeg', 'content-length': '100' }), lookupImpl: async () => [{ address: '93.184.216.34' }], now: () => new Date('2026-12-21T10:00:00Z'), sleep: async () => {} });
  assert.equal(result.status, 'PUBLISHED');
  assert.equal(result.publication.instagramMediaId, 'media-id');
  assert.deepEqual(accountIds, ['ig-id', 'ig-id', 'ig-id']);
  assert.ok(calls.some((call) => call.kind === 'step' && call.update.$set.providerContainerId === 'container-id'));
  assert.ok(calls.some((call) => call.kind === 'claim_or_complete' && call.update.$set.status === 'PUBLISHED'));
});

test('retryable Instagram provider failures release the lease for BullMQ retry and duplicate claims remain idempotent', async () => {
  let released; let claim = true;
  const publication = { _id: 'publication-id', workspace: 'workspace-id', instagramConnection: 'connection-id', mediaUrl: 'https://cdn.example.test/image.jpg', caption: '', status: 'PROCESSING', providerContainerId: null };
  const model = {
    findOneAndUpdate: () => ({ lean: async () => { if (claim) { claim = false; return publication; } return null; } }),
    updateOne: (_filter, update) => { released = update; return Promise.resolve({ matchedCount: 1 }); },
    findOne: () => ({ select: () => ({ lean: async () => ({ status: 'PUBLISHED', instagramMediaId: 'existing-media' }) }) }),
  };
  const graph = { getAccount: async () => ({ id: 'ig-id' }), publishingLimit: async () => ({ data: { quota_usage: 0 } }), createMediaContainer: async () => { throw Object.assign(new Error('temporary provider failure'), { code: 'provider_unreachable', retryable: true }); } };
  const connectionService = { graphService: graph, access: async (_workspace, _connection, operation) => operation({ connection: { instagramAccountId: 'ig-id' }, token: 'token' }) };
  await assert.rejects(() => publishInstagramPublication({ publicationId: 'publication-id', workspaceId: 'workspace-id', connectionService, publicationModel: model, fetchImpl: async () => response({}, 200, { 'content-type': 'image/jpeg' }), lookupImpl: async () => [{ address: '93.184.216.34' }], now: () => new Date('2026-12-21T10:00:00Z'), sleep: async () => {}, attempt: 0 }), /temporary provider failure/);
  assert.equal(released.$set.status, 'SCHEDULED');
  const duplicate = await publishInstagramPublication({ publicationId: 'publication-id', workspaceId: 'workspace-id', connectionService, publicationModel: model, now: () => new Date('2026-12-21T10:00:00Z') });
  assert.equal(duplicate.status, 'PUBLISHED');
  assert.equal(duplicate.instagramMediaId, 'existing-media');
});

test('Instagram worker refreshes the Drive proxy URL before creating a Meta container', async () => {
  const calls = []; let claim = true;
  const publication = { _id: 'publication-id', workspace: 'workspace-id', instagramConnection: 'connection-id', mediaAsset: 'asset-id', googleConnection: 'google-id', driveFileId: 'drive-file-id', mediaUrl: 'https://api.example.test/expired', caption: 'Hello', status: 'PROCESSING', providerContainerId: null };
  const model = {
    findOneAndUpdate: (_filter, update) => { calls.push({ kind: 'claim_or_complete', update }); return { lean: async () => { if (claim) { claim = false; return publication; } return { ...publication, status: 'PUBLISHED', instagramMediaId: 'media-id' }; } }; },
    updateOne: (filter, update) => { calls.push({ kind: 'update', filter, update }); return Promise.resolve({ matchedCount: 1 }); },
  };
  const graph = { getAccount: async () => ({ id: 'ig-id' }), publishingLimit: async () => ({ data: { quota_usage: 0 } }), createMediaContainer: async (_token, _account, input) => { calls.push({ kind: 'container', input }); return { id: 'container-id' }; }, containerStatus: async () => 'FINISHED', publishContainer: async () => ({ id: 'media-id' }) };
  const connectionService = { graphService: graph, access: async (_workspace, _connection, operation) => operation({ connection: { instagramAccountId: 'ig-id' }, token: 'token' }) };
  const driveMediaService = { refreshForPublication: async (input) => { assert.deepEqual(input, { workspaceId: 'workspace-id', assetId: 'asset-id', googleConnectionId: 'google-id', driveFileId: 'drive-file-id' }); return { url: 'https://api.example.test/fresh-drive-proxy' }; } };
  const result = await publishInstagramPublication({ publicationId: 'publication-id', workspaceId: 'workspace-id', connectionService, driveMediaService, publicationModel: model, fetchImpl: async () => response({}, 200, { 'content-type': 'image/jpeg', 'content-length': '100' }), lookupImpl: async () => [{ address: '93.184.216.34' }], now: () => new Date('2026-12-21T10:00:00Z'), sleep: async () => {} });
  assert.equal(result.status, 'PUBLISHED');
  assert.equal(calls.find((call) => call.kind === 'container').input.imageUrl, 'https://api.example.test/fresh-drive-proxy');
  assert.ok(calls.some((call) => call.kind === 'update' && call.update.$set.mediaUrl === 'https://api.example.test/fresh-drive-proxy'));
});
