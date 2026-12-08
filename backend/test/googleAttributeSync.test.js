import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeAttributeMetadata, syncGoogleAttributes, toGoogleAttribute } from '../services/googleAttributeSyncService.js';

const link = { workspace: 'workspace-1', googleConnection: 'connection-1', locationResource: 'accounts/account-1/locations/location-1', status: 'linked' };
const metadata = [{ attributeId: 'attributes/has_wheelchair_accessible_seating', valueType: 'BOOL', displayName: 'Wheelchair access' }, { attributeId: 'attributes/wi_fi', valueType: 'REPEATED_ENUM', displayName: 'Wi-Fi', valueMetadata: [{ value: 'free_wi_fi', displayName: 'Free Wi-Fi' }] }];
const connection = { withAccessToken: async (_user, operation) => ({ data: await operation('access-token') }) };

test('metadata normalization accepts the documented and safe response shapes', () => {
  const entries = [{ attributeId: 'attributes/parking', valueType: 'BOOL' }];
  assert.deepEqual(normalizeAttributeMetadata({ attributeMetadata: entries }), entries);
  assert.deepEqual(normalizeAttributeMetadata(entries), entries);
  assert.deepEqual(normalizeAttributeMetadata({ attributes: entries }), entries);
  assert.deepEqual(normalizeAttributeMetadata({ attributeMetadata: [{ valueType: 'BOOL' }, null] }), []);
  assert.deepEqual(normalizeAttributeMetadata({}), []);
});

test('attribute values use Google metadata value types and update masks', async () => {
  const calls = [];
  let reads = 0;
  const result = await syncGoogleAttributes({ values: { 'attributes/has_wheelchair_accessible_seating': true, 'attributes/wi_fi': ['free_wi_fi'], 'attributes/not_supported': true }, locationId: 'location-1', workspaceId: 'workspace-1', userId: 'user-1', link, connectionService: connection, profileClient: { attributeMetadata: async () => ({ attributeMetadata: metadata }), getAttributes: async () => { reads += 1; return reads === 1 ? { attributes: [] } : { attributes: [{ name: 'attributes/has_wheelchair_accessible_seating', values: [true] }, { name: 'attributes/wi_fi', repeatedEnumValue: { setValues: ['free_wi_fi'] } }] }; }, updateAttributes: async (_token, _id, attributes, mask) => { calls.push({ attributes, mask }); } } });
  assert.equal(result.status, 'SYNCED');
  assert.deepEqual(calls[0].mask, ['attributes/has_wheelchair_accessible_seating', 'attributes/wi_fi']);
  assert.deepEqual(calls[0].attributes, [{ name: 'attributes/has_wheelchair_accessible_seating', values: [true] }, { name: 'attributes/wi_fi', repeatedEnumValue: { setValues: ['free_wi_fi'] } }]);
  assert.deepEqual(result.unsupported, ['attributes/not_supported']);
});

test('existing values avoid unnecessary writes and are verified', async () => {
  let writes = 0; let reads = 0;
  const result = await syncGoogleAttributes({ values: { 'attributes/has_wheelchair_accessible_seating': true }, locationId: 'location-1', workspaceId: 'workspace-1', userId: 'user-1', link, connectionService: connection, profileClient: { attributeMetadata: async () => ({ attributeMetadata: metadata }), getAttributes: async () => { reads += 1; return { attributes: [{ name: 'attributes/has_wheelchair_accessible_seating', values: [true] }] }; }, updateAttributes: async () => { writes += 1; } } });
  assert.equal(result.status, 'SYNCED'); assert.equal(writes, 0); assert.equal(reads, 2);
});

test('provider failures are isolated and sanitized', async () => {
  const error = Object.assign(new Error('provider details'), { response: { status: 403, data: { error: { status: 'PERMISSION_DENIED', message: 'Attribute access denied' } } } });
  const result = await syncGoogleAttributes({ values: { 'attributes/has_wheelchair_accessible_seating': true }, locationId: 'location-1', workspaceId: 'workspace-1', userId: 'user-1', link, connectionService: connection, logger: { warn() {} }, profileClient: { attributeMetadata: async () => { throw error; }, getAttributes: async () => ({ attributes: [] }) } });
  assert.equal(result.status, 'FAILED'); assert.match(result.error, /403/); assert.match(result.error, /PERMISSION_DENIED/); assert.doesNotMatch(result.error, /access_token|refresh_token/);
});

test('unsupported value types do not produce an update payload', () => {
  assert.equal(toGoogleAttribute({ attributeId: 'attributes/unknown', valueType: 'LOCATION' }, 'x'), null);
});
