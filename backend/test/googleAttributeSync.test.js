import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeAttributeMetadata, syncGoogleAttributes, toGoogleAttribute } from '../services/googleAttributeSyncService.js';

const link = { workspace: 'workspace-1', googleConnection: 'connection-1', locationResource: 'accounts/account-1/locations/location-1', status: 'linked' };
const metadata = [{ parent: 'attributes/has_wheelchair_accessible_seating', valueType: 'BOOL', displayName: 'Wheelchair access' }, { parent: 'attributes/wi_fi', valueType: 'REPEATED_ENUM', displayName: 'Wi-Fi', valueMetadata: [{ value: 'free_wi_fi', displayName: 'Free Wi-Fi' }] }];
const connection = { withAccessToken: async (_user, operation) => ({ data: await operation('access-token') }) };

test('metadata normalization accepts the documented and safe response shapes', () => {
  const entries = [{ parent: 'attributes/parking', valueType: 'BOOL', displayName: 'Parking', repeatable: false, valueMetadata: [] }];
  const normalized = normalizeAttributeMetadata({ attributeMetadata: entries });
  assert.equal(normalized.length, 1);
  assert.equal(normalized[0].attributeId, 'attributes/parking');
  assert.equal(normalized[0].valueType, 'BOOLEAN');
  assert.deepEqual(normalizeAttributeMetadata(entries), normalized);
  assert.deepEqual(normalizeAttributeMetadata({ attributes: entries }), normalized);
  assert.deepEqual(normalizeAttributeMetadata({ attributeMetadata: [{ valueType: 'BOOL' }, null] }), []);
  assert.deepEqual(normalizeAttributeMetadata({}), []);
});

test('realistic Google v1 metadata retains all supported records and maps value types', () => {
  const types = ['BOOL', 'ENUM', 'REPEATED_ENUM', 'URL'];
  const fixture = Array.from({ length: 28 }, (_, index) => ({
    parent: `attributes/test_${index}`,
    valueType: types[index % types.length],
    displayName: `Attribute ${index}`,
    groupDisplayName: 'General',
    repeatable: index % 2 === 0,
    valueMetadata: types[index % types.length] === 'ENUM' ? [{ value: 'choice', displayName: 'Choice' }] : [],
    deprecated: false,
  }));
  const normalized = normalizeAttributeMetadata({ attributeMetadata: [...fixture, { valueType: 'BOOL' }, null] });
  assert.equal(normalized.length, 28);
  assert.deepEqual(normalized.reduce((counts, item) => { counts[item.googleValueType] = (counts[item.googleValueType] || 0) + 1; return counts; }, {}), { BOOL: 7, ENUM: 7, REPEATED_ENUM: 7, URL: 7 });
  assert.equal(normalized[0].parent, 'attributes/test_0');
  assert.equal(normalized[0].attributeId, normalized[0].parent);
  assert.equal(normalized[0].valueType, 'BOOLEAN');
});

test('deprecated metadata is retained for diagnostics but excluded from sync metadata', async () => {
  let writes = 0;
  const result = await syncGoogleAttributes({ values: { 'attributes/old': true }, locationId: 'location-1', workspaceId: 'workspace-1', userId: 'user-1', link, connectionService: connection, profileClient: { attributeMetadata: async () => ({ attributeMetadata: [{ parent: 'attributes/old', valueType: 'BOOL', deprecated: true }] }), getAttributes: async () => ({ attributes: [] }), updateAttributes: async () => { writes += 1; } } });
  assert.equal(result.status, 'NOT_SUPPORTED');
  assert.equal(writes, 0);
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
