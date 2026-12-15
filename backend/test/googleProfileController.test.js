import assert from 'node:assert/strict';
import test from 'node:test';
import Business from '../models/Business.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import { createGoogleProfileController } from '../controllers/googleProfileController.js';

const request = (overrides = {}) => ({
  user: { _id: 'user-1' },
  params: { businessId: '507f1f77bcf86cd799439011', accountId: '123', locationId: '456' },
  query: { connectionId: 'connection-1' },
  body: { confirmed: true, description: 'Updated description' },
  ...overrides,
});

const response = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(value) { this.body = value; return this; },
});

function linkedLocation(t, linked = true) {
  t.mock.method(Business, 'exists', async () => linked);
  t.mock.method(GoogleLocationLink, 'findOne', () => ({
    select: () => ({ lean: async () => linked ? { googleConnection: 'connection-1' } : null }),
  }));
}

test('successful nested provider response returns the direct profile without location.data', async (t) => {
  linkedLocation(t);
  const calls = [];
  const controller = createGoogleProfileController({
    withAccessToken: async (_user, operation, options) => {
      calls.push(options);
      return { data: await operation('access-token') };
    },
  }, {
    updateLocation: async (token, locationId, profile, updateMask) => {
      assert.equal(token, 'access-token');
      assert.equal(locationId, '456');
      assert.deepEqual(profile, { profile: { description: 'Updated description' } });
      assert.deepEqual(updateMask, ['profile.description']);
      return { data: { name: 'locations/456', title: 'Technovahub', profile: { description: 'Updated description' } } };
    },
  });
  const res = response();
  await controller.update(request(), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.location.name, 'locations/456');
  assert.equal(res.body.location.title, 'Technovahub');
  assert.equal(res.body.location.data, undefined);
  assert.deepEqual(res.body.updatedFields, ['profile.description']);
  assert.equal(calls[0].connectionId, 'connection-1');
  assert.doesNotMatch(JSON.stringify(res.body), /access-token|credential|secret/i);
});

test('provider errors retain safe status mapping', async (t) => {
  for (const [status, expected, code] of [[403, 403, 'google_permission_denied'], [404, 404, 'location_not_found'], [429, 429, 'google_rate_limited']]) {
    linkedLocation(t);
    const controller = createGoogleProfileController({
      withAccessToken: async () => ({ providerError: { response: { status } } }),
    }, { updateLocation: async () => ({}) });
    const res = response();
    await controller.update(request(), res);
    assert.equal(res.statusCode, expected);
    assert.equal(res.body.code, code);
    assert.doesNotMatch(JSON.stringify(res.body), /token|credential|secret/i);
  }
});

test('provider errors nested by withAccessToken retain their status instead of becoming generic confirmation failures', async (t) => {
  for (const [status, expected, code] of [[403, 403, 'google_permission_denied'], [404, 404, 'location_not_found'], [429, 429, 'google_rate_limited']]) {
    linkedLocation(t);
    const providerError = { response: { status }, message: 'private provider detail' };
    const controller = createGoogleProfileController({
      withAccessToken: async (_user, operation) => ({ data: await operation('access-token') }),
    }, { updateLocation: async () => ({ providerError }) });
    const res = response();
    await controller.update(request(), res);
    assert.equal(res.statusCode, expected);
    assert.equal(res.body.code, code);
    assert.doesNotMatch(JSON.stringify(res.body), /private provider detail|access-token|credential|secret/i);
  }
});

test('profile confirmation accepts raw and single-wrapped profiles but rejects empty or partial responses', async (t) => {
  for (const providerResult of [
    { name: 'locations/456', title: 'Technovahub' },
    { data: { name: 'locations/456', title: 'Technovahub' } },
    { data: { data: { name: 'locations/456', title: 'Technovahub' } } },
  ]) {
    linkedLocation(t);
    const controller = createGoogleProfileController({ withAccessToken: async () => providerResult }, { updateLocation: async () => ({}) });
    const res = response();
    await controller.update(request(), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.location.name, 'locations/456');
    assert.equal(res.body.location.data, undefined);
  }

  for (const providerResult of [{}, { data: {} }, { data: { data: { title: 'Technovahub' } } }]) {
    linkedLocation(t);
    const controller = createGoogleProfileController({ withAccessToken: async () => providerResult }, { updateLocation: async () => ({}) });
    const res = response();
    await controller.update(request(), res);
    assert.equal(res.statusCode, 502);
    assert.equal(res.body.code, 'profile_update_unconfirmed');
  }
});

test('reauthorization-required connections are rejected before provider writes', async (t) => {
  linkedLocation(t);
  let called = false;
  const controller = createGoogleProfileController({
    withAccessToken: async () => ({ connectionStatus: 'reauthorization_required' }),
  }, { updateLocation: async () => { called = true; return {}; } });
  const res = response();
  await controller.update(request(), res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'reauthorization_required');
  assert.equal(called, false);
});

test('invalid and unlinked targets are rejected without provider calls', async (t) => {
  let called = false;
  const controller = createGoogleProfileController({ withAccessToken: async () => ({ data: {} }) }, { updateLocation: async () => { called = true; return {}; } });
  const invalid = response();
  await controller.update(request({ params: { businessId: 'not-an-object-id', accountId: '123', locationId: '456' } }), invalid);
  assert.equal(invalid.statusCode, 400);

  linkedLocation(t, false);
  const unlinked = response();
  await controller.update(request(), unlinked);
  assert.equal(unlinked.statusCode, 409);
  assert.equal(unlinked.body.code, 'location_not_linked');
  assert.equal(called, false);
});
