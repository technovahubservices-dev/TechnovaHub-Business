import assert from 'node:assert/strict';
import test from 'node:test';
import Business from '../models/Business.js';
import GoogleConnection from '../models/GoogleConnection.js';
import WorkspaceMembership from '../models/WorkspaceMembership.js';
import { GOOGLE_DRIVE_SCOPE, GOOGLE_SCOPE } from '../services/googleOAuthClient.js';
import { createGoogleDirectoryController, normalizeLocationPhoneNumbers } from '../controllers/googleDirectoryController.js';

const response = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(value) { this.body = value; return this; },
});

const request = () => ({
  user: { _id: 'user-1' },
  tenant: { businessId: 'workspace-1' },
  params: { accountId: '123', locationId: '456' },
  query: { connectionId: 'connection-1' },
});

test('phone normalization fills only an omitted optional additionalPhones field', () => {
  const normalized = normalizeLocationPhoneNumbers({ name: 'locations/456', phoneNumbers: { primaryPhone: '+91 1234567890' } });
  assert.deepEqual(normalized.phoneNumbers, { primaryPhone: '+91 1234567890', additionalPhones: [] });
  const existing = { name: 'locations/456', phoneNumbers: { primaryPhone: '+91 1234567890', additionalPhones: ['+91 2222222222'] } };
  assert.deepEqual(normalizeLocationPhoneNumbers(existing), existing);
  for (const location of [
    { name: 'locations/456' },
    { name: 'locations/456', phoneNumbers: {} },
    { name: 'locations/456', phoneNumbers: { additionalPhones: [] } },
    { name: 'locations/456', phoneNumbers: { primaryPhone: '+91 1234567890', additionalPhones: '+91 2222222222' } },
    { name: 'locations/456', phoneNumbers: { primaryPhone: '+91 1234567890', additionalPhones: ['1', '2', '3'] } },
  ]) assert.deepEqual(normalizeLocationPhoneNumbers(location), location);
});

test('connection list requires the Drive scope before reporting a Google connection as connected', async (t) => {
  t.mock.method(WorkspaceMembership, 'exists', async () => true);
  t.mock.method(GoogleConnection, 'find', () => ({ select: () => ({ lean: async () => [
    { _id: 'connection-without-drive', credentials: { scopes: [GOOGLE_SCOPE] }, connectedAt: null },
    { _id: 'connection-with-drive', credentials: { scopes: [GOOGLE_SCOPE, GOOGLE_DRIVE_SCOPE] }, connectedAt: null },
  ] }) }));
  const controller = createGoogleDirectoryController({});
  const res = response();
  await controller.connections({ user: { _id: 'user-1', activeWorkspace: 'workspace-1' } }, res);
  assert.deepEqual(res.body.connections.map(({ connectionId, status }) => ({ connectionId, status })), [
    { connectionId: 'connection-without-drive', status: 'reauthorization_required' },
    { connectionId: 'connection-with-drive', status: 'connected' },
  ]);
});

test('profile GET returns the provider profile directly under location', async (t) => {
  t.mock.method(Business, 'exists', async () => true);
  const diagnostics = [];
  t.mock.method(console, 'info', (...args) => diagnostics.push(args));
  const controller = createGoogleDirectoryController(
    { withAccessToken: async (_user, operation) => ({ data: await operation('token') }) },
    { location: async (token, locationId) => { assert.equal(token, 'token'); assert.equal(locationId, '456'); return { name: 'locations/456', title: 'Technovahub', categories: { primaryCategory: { displayName: 'Software company' } }, profile: { description: 'About us' }, storefrontAddress: { locality: 'Puducherry' }, phoneNumbers: { primaryPhone: '+91 1234567890', additionalPhones: ['+91 2222222222'] } }; } },
  );
  const res = response();
  await controller.location(request(), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.location.title, 'Technovahub');
  assert.equal(res.body.location.profile.description, 'About us');
  assert.equal(res.body.location.storefrontAddress.locality, 'Puducherry');
  assert.equal(res.body.location.data, undefined);
  assert.equal(res.body.connectionId, 'connection-1');
  assert.deepEqual(diagnostics.find(([label]) => label === 'Google profile phone metadata')?.[1], { hasPhoneNumbers: true, hasPrimaryPhone: true, hasAdditionalPhones: true, additionalPhoneCount: 1 });
  assert.doesNotMatch(JSON.stringify(res.body), /token|credential|secret/i);
});

test('profile GET diagnostics distinguish invalid phone fields without exposing phone values', async (t) => {
  t.mock.method(Business, 'exists', async () => true);
  const diagnostics = [];
  t.mock.method(console, 'info', (...args) => diagnostics.push(args));
  const controller = createGoogleDirectoryController(
    { withAccessToken: async (_user, operation) => ({ data: await operation('token') }) },
    { location: async () => ({ name: 'locations/456', phoneNumbers: { primaryPhone: '+91 1234567890', additionalPhones: '+91 2222222222' } }) },
  );
  const res = response();
  await controller.location(request(), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(diagnostics.find(([label]) => label === 'Google profile phone metadata')?.[1], { hasPhoneNumbers: true, hasPrimaryPhone: true, hasAdditionalPhones: false, additionalPhoneCount: undefined });
  assert.doesNotMatch(JSON.stringify(diagnostics), /1234567890|2222222222|token|credential|secret/i);
});

test('profile GET normalizes an omitted optional additional phone list', async (t) => {
  t.mock.method(Business, 'exists', async () => true);
  const controller = createGoogleDirectoryController(
    { withAccessToken: async (_user, operation) => ({ data: await operation('token') }) },
    { location: async () => ({ name: 'locations/456', phoneNumbers: { primaryPhone: '+91 1234567890' } }) },
  );
  const res = response();
  await controller.location(request(), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.location.phoneNumbers, { primaryPhone: '+91 1234567890', additionalPhones: [] });
});

test('profile GET preserves connection and provider error handling', async (t) => {
  t.mock.method(Business, 'exists', async () => true);
  const connectionErrorController = createGoogleDirectoryController(
    { withAccessToken: async () => ({ connectionStatus: 'reauthorization_required' }) },
    { location: async () => ({}) },
  );
  const connectionResponse = response();
  await connectionErrorController.location(request(), connectionResponse);
  assert.equal(connectionResponse.statusCode, 409);
  assert.equal(connectionResponse.body.code, 'reauthorization_required');

  const providerErrorController = createGoogleDirectoryController(
    { withAccessToken: async () => ({ providerError: { response: { status: 403, data: { error: { status: 'PERMISSION_DENIED' } } } } }) },
    { location: async () => ({}) },
  );
  const providerResponse = response();
  await providerErrorController.location(request(), providerResponse);
  assert.equal(providerResponse.statusCode, 403);
  assert.doesNotMatch(JSON.stringify(providerResponse.body), /token|credential|secret/i);
});

test('profile GET rejects an unlinked location before calling Google', async (t) => {
  t.mock.method(Business, 'exists', async () => false);
  let providerCalled = false;
  const controller = createGoogleDirectoryController(
    { withAccessToken: async () => ({ data: {} }) },
    { location: async () => { providerCalled = true; return {}; } },
  );
  const res = response();
  await controller.location(request(), res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'location_not_linked');
  assert.equal(providerCalled, false);
});
