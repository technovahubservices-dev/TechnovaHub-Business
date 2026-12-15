import assert from 'node:assert/strict';
import test from 'node:test';
import Business from '../models/Business.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import { createGoogleProfileController, parseProfileUpdate } from '../controllers/googleProfileController.js';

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

test('description and website updates exclude phone fields from the payload and mask', () => {
  const description = parseProfileUpdate({ confirmed: true, description: 'Updated description' });
  assert.deepEqual(description.updateMask, ['profile.description']);
  assert.equal(description.profile.phoneNumbers, undefined);
  const website = parseProfileUpdate({ confirmed: true, websiteUri: 'https://example.test' });
  assert.deepEqual(website.updateMask, ['websiteUri']);
  assert.equal(website.profile.phoneNumbers, undefined);
  const phoneOnly = parseProfileUpdate({ confirmed: true, primaryPhone: '+91 1234567890' });
  assert.match(phoneOnly.error, /both.*primary phone.*additional/i);
});

test('phone updates send the complete phone object, preserve numbers, and support intentional clearing', () => {
  const primary = parseProfileUpdate({ confirmed: true, primaryPhone: '+91 1234567890', additionalPhones: ['+91 2222222222', '+91 3333333333'] });
  assert.deepEqual(primary.updateMask, ['phoneNumbers']);
  assert.deepEqual(primary.profile.phoneNumbers, { primaryPhone: '+91 1234567890', additionalPhones: ['+91 2222222222', '+91 3333333333'] });
  const additional = parseProfileUpdate({ confirmed: true, primaryPhone: '+91 1234567890', additionalPhones: ['+91 4444444444'] });
  assert.deepEqual(additional.profile.phoneNumbers.additionalPhones, ['+91 4444444444']);
  const cleared = parseProfileUpdate({ confirmed: true, primaryPhone: '+91 1234567890', additionalPhones: [] });
  assert.deepEqual(cleared.profile.phoneNumbers, { primaryPhone: '+91 1234567890', additionalPhones: [] });
  assert.match(parseProfileUpdate({ confirmed: true, additionalPhones: [] }).error, /both.*primary phone/i);
  assert.match(parseProfileUpdate({ confirmed: true, primaryPhone: '+91 1234567890', additionalPhones: ['+91 1', '+91 2', '+91 3'] }).error, /no more than two/i);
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

test('400 field violations are logged with safe provider diagnostics', async (t) => {
  linkedLocation(t);
  const logs = [];
  t.mock.method(console, 'warn', (...args) => logs.push(args));
  const providerError = {
    message: 'private transport message',
    response: {
      status: 400,
      data: {
        error: {
          code: 400,
          status: 'INVALID_ARGUMENT',
          message: 'Phone update requires both phone fields.',
          details: [{ fieldViolations: [{ field: 'phoneNumbers.primaryPhone', description: 'Both phone fields must be provided.' }] }],
        },
      },
    },
  };
  const controller = createGoogleProfileController({
    withAccessToken: async (_user, operation) => ({ data: await operation('access-token') }),
  }, { updateLocation: async () => ({ providerError }) });
  const res = response();
  await controller.update(request(), res);
  assert.equal(res.statusCode, 502);
  const diagnostic = logs.find(([label]) => label === 'Google profile update provider error')?.[1];
  assert.deepEqual(diagnostic, {
    httpStatus: 400,
    providerCode: 'INVALID_ARGUMENT',
    providerMessage: 'Phone update requires both phone fields.',
    fieldViolations: [{ field: 'phoneNumbers.primaryPhone', description: 'Both phone fields must be provided.' }],
  });
  assert.doesNotMatch(JSON.stringify(diagnostic), /access-token|private transport|authorization|secret/i);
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
