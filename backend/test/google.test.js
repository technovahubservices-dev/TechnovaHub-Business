import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import express from 'express';
import { google } from 'googleapis';
import mongoose from 'mongoose';
import { readGoogleConfig } from '../config/google.js';
import { signAccessToken } from '../config/jwt.js';
import GoogleConnection from '../models/GoogleConnection.js';
import User from '../models/User.js';
import createGoogleRoutes from '../routes/googleRoutes.js';
import { googleBusinessProfileClient } from '../services/googleBusinessProfileClient.js';
import { parseProfileUpdate } from '../controllers/googleProfileController.js';
import { createGoogleOAuthClient, GOOGLE_DRIVE_SCOPE, GOOGLE_SCOPE } from '../services/googleOAuthClient.js';
import { decryptToken, encryptToken } from '../utils/tokenEncryption.js';

const key = randomBytes(32);
const env = {
  GOOGLE_CLIENT_ID: 'test-client.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'test-client-secret',
  GOOGLE_REDIRECT_URI: 'https://api.example.test/api/google/callback',
  GOOGLE_TOKEN_ENCRYPTION_KEY: key.toString('base64'),
  FRONTEND_URL: 'https://app.example.test/integrations',
};
const config = readGoogleConfig(env);
const jwtConfig = { secret: randomBytes(32), expiresIn: 600 };
const tokenData = () => ({ access_token: 'google-access-value', refresh_token: 'google-refresh-value', expiry_date: Date.now() + 3600_000, scope: `${GOOGLE_SCOPE} ${GOOGLE_DRIVE_SCOPE}` });
const googleError = (error) => Object.assign(new Error('Provider details'), { response: { data: { error } } });
const profileError = (status, reason) => Object.assign(new Error('private provider details'), {
  response: { status, data: { error: { details: [{ reason }] } } },
});

test('Business Profile SDK uses v1 endpoints, authorization headers, and restricted field masks', async (t) => {
  const transport = Object.getPrototypeOf(new google.auth.OAuth2().transporter);
  const requests = t.mock.method(transport, 'request', async () => ({ data: {} }));
  await googleBusinessProfileClient.accounts('test-access', { pageSize: 2, pageToken: 'next-account' });
  await googleBusinessProfileClient.locations('test-access', { pageSize: 4, pageToken: 'next-location' });
  await googleBusinessProfileClient.location('test-access', 'locations/456');
  const [account, location, locationDetails] = requests.mock.calls.map(({ arguments: [options] }) => options);
  for (const options of [account, location, locationDetails]) assert.equal(new Headers(options.headers).get('authorization'), 'Bearer test-access');
  assert.equal(String(account.url), 'https://mybusinessaccountmanagement.googleapis.com/v1/accounts');
  assert.equal(String(location.url), 'https://mybusinessbusinessinformation.googleapis.com/v1/accounts/-/locations');
  assert.deepEqual({ ...account.params }, { pageSize: 2, pageToken: 'next-account', fields: 'accounts(name,accountName),nextPageToken' });
  assert.deepEqual({ ...location.params }, { pageSize: 4, pageToken: 'next-location', readMask: 'name,title,storefrontAddress', fields: 'locations(name,title,storefrontAddress),nextPageToken' });
  assert.equal(String(locationDetails.url), 'https://mybusinessbusinessinformation.googleapis.com/v1/locations/456');
  assert.equal(locationDetails.params.readMask, 'title,categories,storefrontAddress,serviceArea,profile.description,serviceItems,websiteUri,phoneNumbers');
});

test('Business Information profile updates use the supported patch mask and safe validation', async (t) => {
  const transport = Object.getPrototypeOf(new google.auth.OAuth2().transporter);
  const request = t.mock.method(transport, 'request', async ({ params, data, url }) => ({ data: { name: 'locations/456', ...(typeof data === 'string' ? JSON.parse(data) : data) }, params, url }));
  const parsed = parseProfileUpdate({ confirmed: true, description: 'A better description', websiteUri: 'https://example.test' });
  assert.deepEqual(parsed.updateMask, ['profile.description', 'websiteUri']);
  assert.deepEqual(parsed.profile, { profile: { description: 'A better description' }, websiteUri: 'https://example.test' });
  const phone = parseProfileUpdate({ confirmed: true, primaryPhone: '+91 1234567890', additionalPhones: ['+91 2222222222'] });
  assert.deepEqual(phone.updateMask, ['phoneNumbers']);
  assert.deepEqual(phone.profile.phoneNumbers, { primaryPhone: '+91 1234567890', additionalPhones: ['+91 2222222222'] });
  assert.match(parseProfileUpdate({ confirmed: true, primaryPhone: '+91 1234567890' }).error, /both.*primary phone.*additional/i);
  assert.match(parseProfileUpdate({ confirmed: true, primaryPhone: '+91 1234567890', additionalPhones: ['+91 1', '+91 2', '+91 3'] }).error, /no more than two/i);
  assert.equal(parseProfileUpdate({ confirmed: true, websiteUri: 'http://example.test' }).error, 'Website must be a valid HTTPS URL.');
  assert.match(parseProfileUpdate({ description: 'x' }).error, /Confirm/);
  const result = await googleBusinessProfileClient.updateLocation('test-access', 'locations/456', parsed.profile, parsed.updateMask);
  assert.equal(result.data.name, 'locations/456');
  assert.equal(String(request.mock.calls[0].arguments[0].url), 'https://mybusinessbusinessinformation.googleapis.com/v1/locations/456');
  assert.equal(request.mock.calls[0].arguments[0].params.updateMask, 'profile.description,websiteUri');
  assert.equal(request.mock.calls[0].arguments[0].data.phoneNumbers, undefined);
});

test('Business Information profile GET preserves the complete phone-number object', async (t) => {
  const transport = Object.getPrototypeOf(new google.auth.OAuth2().transporter);
  const request = t.mock.method(transport, 'request', async ({ params }) => ({ data: { name: 'locations/456', phoneNumbers: { primaryPhone: '+91 1234567890', additionalPhones: ['+91 2222222222', '+91 3333333333'] }, params } }));
  const result = await googleBusinessProfileClient.location('test-access', 'locations/456');
  assert.deepEqual(result.phoneNumbers, { primaryPhone: '+91 1234567890', additionalPhones: ['+91 2222222222', '+91 3333333333'] });
  assert.match(request.mock.calls[0].arguments[0].params.readMask, /phoneNumbers/);
});

test('Google configuration and authorization URL use the expected callback, scope, offline access and PKCE', () => {
  assert.equal(readGoogleConfig({}), null);
  assert.throws(() => readGoogleConfig({ GOOGLE_CLIENT_ID: env.GOOGLE_CLIENT_ID }), /requires/);
  assert.throws(() => readGoogleConfig({ ...env, GOOGLE_TOKEN_ENCRYPTION_KEY: 'short' }), /32-byte/);
  assert.throws(() => readGoogleConfig({ ...env, GOOGLE_REDIRECT_URI: 'http://api.example.test/api/google/callback' }), /HTTPS/);
  assert.throws(() => readGoogleConfig({ ...env, GOOGLE_REDIRECT_URI: env.GOOGLE_REDIRECT_URI + '?foo=bar' }), /no query/);
  const url = new URL(createGoogleOAuthClient(config).authorizeUrl('sample-state', 'sample-challenge'));
  assert.equal(url.origin, 'https://accounts.google.com');
  const parameters = Object.fromEntries(url.searchParams);
  for (const [name, value] of Object.entries({
    scope: `${GOOGLE_SCOPE} ${GOOGLE_DRIVE_SCOPE}`, state: 'sample-state', code_challenge: 'sample-challenge', code_challenge_method: 'S256',
    response_type: 'code', access_type: 'offline', prompt: 'consent', redirect_uri: env.GOOGLE_REDIRECT_URI,
  })) assert.equal(parameters[name], value);
  assert.equal(parameters.client_secret, undefined);
});

test('AES-256-GCM round-trips credentials and rejects tampering, wrong keys, and swapped contexts', () => {
  const context = 'google:user1:refresh';
  const envelope = encryptToken('test-refresh-token', key, context);
  assert.notEqual(envelope, encryptToken('test-refresh-token', key, context));
  assert.equal(envelope.includes('test-refresh-token'), false);
  assert.equal(decryptToken(envelope, key, context), 'test-refresh-token');
  const [iv, ciphertext, tag] = envelope.split('.');
  const changed = `${iv}.${ciphertext}.${tag[0] === 'A' ? 'B' : 'A'}${tag.slice(1)}`;
  assert.throws(() => decryptToken(changed, key, context));
  assert.throws(() => decryptToken(envelope, randomBytes(32), context));
  assert.throws(() => decryptToken(envelope, key, 'google:user1:access'));
  assert.throws(() => decryptToken(envelope, key, 'google:user2:refresh'));
});

test('Google SDK sends the PKCE verifier, preserves refresh rotation, and revokes via POST body', async (t) => {
  const transport = Object.getPrototypeOf(new google.auth.OAuth2().transporter);
  const request = t.mock.method(transport, 'request', async ({ data }) => ({
    data: { access_token: 'issued-access', refresh_token: `issued-for-${data.get('grant_type')}`, expires_in: 3600 },
  }));
  const client = createGoogleOAuthClient(config);
  assert.equal((await client.exchange('test-code', 'test-verifier')).refresh_token, 'issued-for-authorization_code');
  assert.equal((await client.refresh('old-token')).refresh_token, 'issued-for-refresh_token');
  await client.revoke('issued-for-refresh_token');
  const [exchange, refresh, revoke] = request.mock.calls.map(({ arguments: [options] }) => options);
  assert.equal(exchange.data.get('code_verifier'), 'test-verifier');
  assert.equal(exchange.data.get('redirect_uri'), env.GOOGLE_REDIRECT_URI);
  assert.equal(refresh.data.get('refresh_token'), 'old-token');
  assert.equal(revoke.method, 'POST');
  assert.equal(revoke.url, 'https://oauth2.googleapis.com/revoke');
  assert.equal(revoke.data.get('token'), 'issued-for-refresh_token');
});

function mockCollections(t, activeUsers) {
  const records = new Map();
  const nested = (value, path) => path.split('.').reduce((object, name) => object?.[name], value);
  function matches(record, filter) {
    return Object.entries(filter).every(([path, value]) => {
      if (path === '$or') return value.some((condition) => matches(record, condition));
      const actual = nested(record, path);
      if (Object.hasOwn(value, '$exists')) return (actual !== undefined) === value.$exists;
      if (Object.hasOwn(value, '$gt')) return actual > value.$gt;
      if (Object.hasOwn(value, '$lte')) return actual <= value.$lte;
      if (Object.hasOwn(value, '$ne')) return actual !== value.$ne;
      return String(actual) === String(value);
    });
  }
  const find = (filter) => [...records.values()].find((record) => matches(record, filter));
  function apply(record, update) {
    Object.assign(record, update.$set);
    for (const field of Object.keys(update.$unset ?? {})) delete record[field];
  }

  t.mock.method(User.collection, 'findOne', async ({ _id }) => activeUsers.get(String(_id)) ?? null);
  t.mock.method(GoogleConnection.collection, 'findOne', async (filter) => find(filter) ?? null);
  t.mock.method(GoogleConnection.collection, 'findOneAndUpdate', async (filter, update) => {
    const record = find(filter);
    if (!record) return null;
    apply(record, update);
    return { ...record };
  });
  t.mock.method(GoogleConnection.collection, 'updateOne', async (filter, update, options) => {
    let record = find(filter);
    if (!record && options.upsert) {
      const { user } = filter;
      if (records.has(String(user))) throw Object.assign(new Error('Duplicate user'), { code: 11000 });
      record = { _id: new mongoose.Types.ObjectId(), user, ...update.$setOnInsert };
      records.set(String(user), record);
    }
    if (record) apply(record, update);
    return { matchedCount: record ? 1 : 0 };
  });
  t.mock.method(GoogleConnection.collection, 'deleteOne', async (filter) => {
    const record = find(filter);
    return { deletedCount: record && records.delete(String(record.user)) ? 1 : 0 };
  });
  return records;
}

test('Google OAuth routes and credential lifecycle', async (t) => {
  function activeUser(name) {
    return { _id: new mongoose.Types.ObjectId(), name, email: `${name}@example.test`, role: 'business_owner', isActive: true };
  }
  const alice = activeUser('alice');
  const bob = activeUser('bob');
  const activeUsers = new Map([[String(alice._id), alice], [String(bob._id), bob]]);
  const records = mockCollections(t, activeUsers);
  const record = () => records.get(String(alice._id));
  const authorizeUrl = createGoogleOAuthClient(config).authorizeUrl;
  const exchange = t.mock.fn(async () => tokenData());
  const refresh = t.mock.fn(async () => ({ ...tokenData(), refresh_token: undefined }));
  const revoke = t.mock.fn(async () => {});
  const accounts = t.mock.fn(async (_access, { pageToken }) => pageToken ? {} : {
    accounts: [{ name: 'accounts/1', accountName: 'Example Business', verificationState: 'UNVERIFIED' }],
    nextPageToken: 'account-next',
  });
  const locations = t.mock.fn(async (_access, { pageToken }) => pageToken ? {
    locations: [{ name: 'locations/2', title: 'Service area' }],
  } : {
    locations: [{ name: 'locations/1', title: 'First Shop', storefrontAddress: {
      addressLines: ['1 Main Street', 'Unit 3'], locality: 'Pune', administrativeArea: 'MH', postalCode: '411001', regionCode: 'IN',
    }, websiteUri: 'https://hidden.example' }], nextPageToken: 'location-next',
  });
  const app = express();
  app.use('/api/google', createGoogleRoutes(jwtConfig, config, { authorizeUrl, exchange, refresh, revoke }, { accounts, locations }));
  app.use('/disabled', createGoogleRoutes(jwtConfig, null));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));

  function request(path, { user, cookie, method = 'GET', prefix = '/api/google' } = {}) {
    const headers = {};
    if (user) headers.Authorization = `Bearer ${signAccessToken(user._id, jwtConfig)}`;
    if (cookie) headers.Cookie = cookie;
    return fetch(`http://127.0.0.1:${server.address().port}${prefix}${path}`, { method, headers, redirect: 'manual' });
  }

  async function start(user = alice, connectionId) {
    const path = connectionId ? `/connect?connectionId=${encodeURIComponent(connectionId)}` : '/connect';
    const response = await request(path, { user });
    assert.equal(response.status, 200);
    const setCookie = response.headers.get('set-cookie');
    assert.match(setCookie, /^__Host-technovahub-google=/);
    assert.match(setCookie, /Max-Age=600; Path=\/;.*HttpOnly; Secure; SameSite=None/);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const url = new URL((await response.json()).authorizationUrl);
    return { cookie: setCookie.split(';')[0], state: url.searchParams.get('state'), challenge: url.searchParams.get('code_challenge') };
  }

  async function callback(flow, query = { code: 'private-oauth-code' }) {
    const response = await request(`/callback?${new URLSearchParams({ state: flow.state, ...query })}`, { cookie: flow.cookie });
    assert.equal(response.status, 303, await response.text());
    assert.equal(response.headers.get('Referrer-Policy'), 'no-referrer');
    const location = new URL(response.headers.get('Location'));
    assert.equal(location.origin + location.pathname, config.frontendUrl);
    assert.deepEqual([...location.searchParams.keys()], ['google']);
    return location.searchParams.get('google');
  }

  const status = async (user = alice) => (await request('/status', { user })).json();
  const disconnect = () => request('/disconnect', { user: alice, method: 'DELETE' });

  await t.test('JWT protection and disabled configuration', async () => {
    for (const [path, method] of [['/connect', 'GET'], ['/status', 'GET'], ['/disconnect', 'DELETE'], ['/accounts', 'GET'], ['/locations', 'GET']]) {
      assert.equal((await request(path, { method })).status, 401);
    }
    assert.equal((await request('/status', { prefix: '/disabled', user: alice })).status, 503);
    assert.equal((await request('/callback', { prefix: '/disabled' })).status, 503);
    assert.deepEqual(await status(), { connected: false, status: 'disconnected' });
  });


  await t.test('state is hashed, browser-bound, time-limited, and usable exactly once', async () => {
    const flow = await start();
    const otherFlow = await start(bob);
    assert.notEqual(flow.state, otherFlow.state);
    assert.equal(JSON.stringify(record()).includes(flow.state), false);
    assert.equal(JSON.stringify(record()).includes(flow.cookie.split('=')[1]), false);
    assert.equal(await callback({ ...flow, cookie: otherFlow.cookie }), 'invalid_state');
    assert.equal(await callback({ ...flow, cookie: undefined }), 'invalid_state');
    assert.equal(await callback(flow, { state: 'tampered', code: 'unused' }), 'invalid_state');
    record().pending.expiresAt = new Date(Date.now() - 1);
    assert.equal(await callback(flow), 'invalid_state');
    assert.equal(exchange.mock.callCount(), 0);

    const valid = await start();
    const results = await Promise.all([callback(valid), callback(valid)]);
    assert.deepEqual(results.sort(), ['connected', 'invalid_state']);
    assert.equal(exchange.mock.callCount(), 1);
    const [, verifier] = exchange.mock.calls[0].arguments;
    assert.equal(createHash('sha256').update(verifier).digest('base64url'), valid.challenge);
    const stored = JSON.stringify(record());
    assert.doesNotMatch(stored, /google-(?:access|refresh)-value|private-oauth-code/);
    assert.equal(decryptToken(record().credentials.access, key, `google:${alice._id}:access`), tokenData().access_token);
    assert.equal(decryptToken(record().credentials.refresh, key, `google:${alice._id}:refresh`), tokenData().refresh_token);
    assert.equal(GoogleConnection.hydrate(record()).toJSON().credentials, undefined);
    const aliceStatus = await status();
    assert.equal(aliceStatus.connected, true);
    assert.deepEqual(Object.keys(aliceStatus).sort(), ['connected', 'connectedAt', 'expiresAt', 'status']);
    assert.deepEqual(await status(bob), { connected: false, status: 'disconnected' });
    assert.equal((await request('/connect', { user: alice })).status, 409);
  });

  await t.test('missing Drive scope is reported and reauthorization updates the same connection', async () => {
    const connectionId = String(record()._id);
    record().credentials.scopes = [GOOGLE_SCOPE];
    assert.deepEqual(await status(), { connected: false, status: 'reauthorization_required' });

    const flow = await start(alice, connectionId);
    assert.equal(await callback(flow), 'connected');
    assert.equal(String(record()._id), connectionId);
    assert.equal(records.size, 2);
    assert.deepEqual(record().credentials.scopes, [GOOGLE_SCOPE, GOOGLE_DRIVE_SCOPE]);
    const reconnected = await status();
    assert.equal(reconnected.connected, true);
    assert.equal(reconnected.status, 'connected');
    assert.ok(reconnected.connectedAt);
    assert.ok(reconnected.expiresAt);
  });

  await t.test('directories enforce user association, page size, pagination, and response fields', async () => {
    const denied = await request('/accounts', { user: bob });
    assert.equal(denied.status, 409);
    assert.equal((await denied.json()).code, 'disconnected');
    assert.equal(accounts.mock.callCount(), 0);

    for (const path of ['/accounts?pageSize=21', '/locations?pageSize=101', '/locations?pageToken=a&pageToken=b', '/accounts?pageToken=']) {
      assert.equal((await request(path, { user: alice })).status, 400);
    }
    const accountPage = await request('/accounts?pageSize=5', { user: alice });
    assert.equal(accountPage.status, 200);
    assert.equal(accountPage.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await accountPage.json(), { accounts: [{ id: 'accounts/1', name: 'Example Business' }], nextPageToken: 'account-next' });
    const emptyPage = await request('/accounts?pageSize=5&pageToken=account-next', { user: alice });
    assert.deepEqual(await emptyPage.json(), { accounts: [], nextPageToken: null });
    assert.deepEqual(accounts.mock.calls[1].arguments, ['google-access-value', { pageSize: 5, pageToken: 'account-next' }]);

    const locationPage = await request('/locations?pageSize=100', { user: alice });
    assert.deepEqual(await locationPage.json(), { locations: [{ id: 'locations/1', name: 'First Shop', address: '1 Main Street, Unit 3, Pune, MH 411001, IN' }], nextPageToken: 'location-next' });
    const last = await request('/locations?pageSize=100&pageToken=location-next', { user: alice });
    assert.deepEqual(await last.json(), { locations: [{ id: 'locations/2', name: 'Service area', address: null }], nextPageToken: null });
  });

  await t.test('directories refresh rejected credentials and sanitize Google API failures', async () => {
    const savedAccess = record().credentials.access;
    const refreshCount = refresh.mock.callCount();
    refresh.mock.mockImplementationOnce(async () => ({ ...tokenData(), access_token: 'new-access-value', refresh_token: undefined }));
    accounts.mock.mockImplementationOnce(async () => { throw profileError(401); });
    assert.equal((await request('/accounts', { user: alice })).status, 200);
    assert.equal(refresh.mock.callCount(), refreshCount + 1);
    assert.notEqual(record().credentials.access, savedAccess);
    assert.equal(accounts.mock.calls.at(-1).arguments[0], 'new-access-value');

    for (const [upstream, reason, clientStatus, path] of [
      [403, 'SERVICE_DISABLED', 403, '/accounts'], [429, 'RATE_LIMITED', 429, '/locations'],
      [500, 'INTERNAL', 502, '/accounts'], [400, 'INVALID_ARGUMENT', 400, '/locations?pageToken=invalid'],
    ]) {
      const provider = path.startsWith('/accounts') ? accounts : locations;
      provider.mock.mockImplementationOnce(async () => { throw profileError(upstream, reason); });
      const response = await request(path, { user: alice });
      assert.equal(response.status, clientStatus);
      assert.doesNotMatch(await response.text(), /private provider details|google-access-value|google-refresh-value/);
    }
    assert.equal((await status()).connected, true);
  });

  await t.test('refresh retains or rotates the encrypted refresh token and handles revoked authorization', async () => {
    const oldRefresh = record().credentials.refresh;
    record().credentials.expiresAt = new Date(Date.now() - 1000);
    assert.equal((await status()).status, 'connected');
    assert.equal(record().credentials.refresh, oldRefresh);

    refresh.mock.mockImplementationOnce(async () => ({ ...tokenData(), refresh_token: 'rotated-token' }));
    record().credentials.expiresAt = new Date(Date.now() - 1000);
    assert.equal((await status()).status, 'connected');
    assert.equal(decryptToken(record().credentials.refresh, key, `google:${alice._id}:refresh`), 'rotated-token');

    refresh.mock.mockImplementationOnce(async () => { throw googleError('temporarily_unavailable'); });
    record().credentials.expiresAt = new Date(Date.now() - 1000);
    const unavailable = await request('/status', { user: alice });
    assert.equal(unavailable.status, 502);
    assert.equal((await unavailable.json()).status, 'refresh_unavailable');
    assert.ok(record().credentials);

    refresh.mock.mockImplementationOnce(async () => { throw googleError('invalid_grant'); });
    const revoked = await status();
    assert.deepEqual(revoked, { connected: false, status: 'reauthorization_required' });
    assert.equal(record().credentials, undefined);
  });

  await t.test('scope revocation clears credentials and reports reauthorization without a SaaS 401', async () => {
    assert.equal(await callback(await start()), 'connected');
    locations.mock.mockImplementationOnce(async () => { throw profileError(403, 'ACCESS_TOKEN_SCOPE_INSUFFICIENT'); });
    const response = await request('/locations', { user: alice });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, 'reauthorization_required');
    assert.equal(record().credentials, undefined);
  });

  await t.test('callback handles cancellation, inactive users, provider errors, missing tokens, and missing scopes', async () => {
    const denied = await start();
    assert.equal(await callback(denied, { error: 'access_denied', error_description: 'never reflected' }), 'cancelled');
    assert.equal(await callback(denied), 'invalid_state');
    assert.equal(await callback(await start(), {}), 'authorization_failed');

    const suspended = await start();
    activeUsers.delete(String(alice._id));
    assert.equal(await callback(suspended), 'account_unavailable');
    activeUsers.set(String(alice._id), alice);

    exchange.mock.mockImplementationOnce(async () => { throw googleError('invalid_grant'); });
    assert.equal(await callback(await start()), 'exchange_failed');
    exchange.mock.mockImplementationOnce(async () => ({ ...tokenData(), refresh_token: undefined }));
    assert.equal(await callback(await start()), 'missing_refresh_token');
    exchange.mock.mockImplementationOnce(async () => ({ ...tokenData(), scope: 'other' }));
    assert.equal(await callback(await start()), 'permission_required');
    assert.equal(record().credentials, undefined);
  });

  await t.test('disconnect invalidates pending attempts, retries failed revocation, and deletes stored credentials', async () => {
    const pending = await start();
    assert.equal((await disconnect()).status, 204);
    assert.equal(await callback(pending), 'invalid_state');

    assert.equal(await callback(await start()), 'connected');
    revoke.mock.mockImplementationOnce(async () => { throw googleError('temporarily_unavailable'); });
    assert.equal((await disconnect()).status, 502);
    assert.deepEqual(await status(), { connected: false, status: 'disconnect_pending' });
    assert.equal((await request('/connect', { user: alice })).status, 409);
    revoke.mock.mockImplementationOnce(async () => { throw googleError('invalid_token'); });
    assert.equal((await disconnect()).status, 204);
    assert.equal(revoke.mock.calls[0].arguments[0], tokenData().refresh_token);
    assert.equal(record(), undefined);
    assert.equal((await disconnect()).status, 204);
    assert.deepEqual(await status(), { connected: false, status: 'disconnected' });
  });
});
