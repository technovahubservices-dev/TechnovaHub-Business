import assert from 'node:assert/strict';
import test from 'node:test';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import { createBusinessAttributesController } from '../controllers/businessAttributesController.js';

const link = { googleConnection: 'connection-1', accountResource: 'accounts/account-1', locationResource: 'accounts/account-1/locations/location-1', displayName: 'Test location', status: 'linked' };
const request = (role = 'business_owner') => ({ user: { _id: 'user-1' }, workspace: { workspace: { _id: 'workspace-1' }, role }, query: { locationId: 'location-1' } });
const response = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } });
const mockLinks = (t) => t.mock.method(GoogleLocationLink, 'find', () => ({ select: () => ({ lean: async () => [link] }) }));

test('metadata endpoint returns normalized Google metadata and values', async (t) => {
  mockLinks(t);
  let metadataCalls = 0;
  let attributeCalls = 0;
  const controller = createBusinessAttributesController({}, {
    connectionService: { withAccessToken: async (_user, operation) => ({ data: await operation('token') }) },
    profileClient: {
      attributeMetadata: async (_token, locationId) => { metadataCalls += 1; assert.equal(locationId, 'location-1'); return { attributeMetadata: [{ parent: 'attributes/parking', valueType: 'BOOL', displayName: 'Parking' }] }; },
      getAttributes: async (_token, locationId) => { attributeCalls += 1; assert.equal(locationId, 'location-1'); return { attributes: [{ name: 'attributes/parking', values: [true] }] }; },
    },
    logger: { info() {}, warn() {} },
  });
  const res = response();
  await controller.google(request(), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, 'NOT_SYNCED');
  assert.equal(res.body.metadata.length, 1);
  assert.equal(res.body.attributes.length, 1);
  assert.equal(res.body.diagnostics.metadataPath, 'attributeMetadata');
  assert.equal(res.body.diagnostics.rawMetadataCount, 1);
  assert.equal(res.body.diagnostics.normalizedMetadataCount, 1);
  assert.equal(res.body.diagnostics.retainedSupportedAttributeCount, 1);
  assert.equal(res.body.diagnostics.httpStatus, 200);
  assert.equal(metadataCalls, 1);
  assert.equal(attributeCalls, 1);
});

test('metadata endpoint distinguishes a valid empty provider response', async (t) => {
  mockLinks(t);
  const controller = createBusinessAttributesController({}, {
    connectionService: { withAccessToken: async (_user, operation) => ({ data: await operation('token') }) },
    profileClient: { attributeMetadata: async () => ({ attributeMetadata: [] }), getAttributes: async () => ({ attributes: [] }) },
    logger: { info() {}, warn() {} },
  });
  const res = response();
  await controller.google(request(), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, 'EMPTY');
  assert.deepEqual(res.body.metadata, []);
  assert.equal(res.body.diagnostics.rawMetadataCount, 0);
  assert.equal(res.body.diagnostics.metadataPath, 'attributeMetadata');
});

test('metadata endpoint preserves provider errors instead of returning empty metadata', async (t) => {
  mockLinks(t);
  const logs = [];
  const controller = createBusinessAttributesController({}, {
    connectionService: { withAccessToken: async () => ({ providerError: { response: { status: 403, data: { error: { status: 'PERMISSION_DENIED', message: 'Scope required' } } } } }) },
    profileClient: { attributeMetadata: async () => ({ attributeMetadata: [] }), getAttributes: async () => ({ attributes: [] }) },
    logger: { info() {}, warn(message, details) { logs.push({ message, details }); } },
  });
  const res = response();
  await controller.google(request(), res);
  assert.equal(res.statusCode, 502);
  assert.equal(res.body.code, 'google_attribute_metadata_failed');
  assert.match(res.body.error, /403/);
  assert.match(res.body.error, /PERMISSION_DENIED/);
  assert.equal(res.body.diagnostics.httpStatus, 403);
  assert.equal(res.body.diagnostics.locationResource, link.locationResource);
  assert.equal(logs[0].details.locationResource, link.locationResource);
  assert.doesNotMatch(JSON.stringify(logs), /token|secret|credential/i);
});

test('metadata diagnostics are not exposed to ordinary workspace members', async (t) => {
  mockLinks(t);
  const controller = createBusinessAttributesController({}, {
    connectionService: { withAccessToken: async (_user, operation) => ({ data: await operation('token') }) },
    profileClient: { attributeMetadata: async () => ({ attributeMetadata: [{ parent: 'attributes/parking', valueType: 'BOOL', displayName: 'Parking' }] }), getAttributes: async () => ({ attributes: [] }) },
    logger: { info() {}, warn() {} },
  });
  const res = response();
  await controller.google(request('staff'), res);
  assert.equal(res.body.diagnostics, undefined);
});
