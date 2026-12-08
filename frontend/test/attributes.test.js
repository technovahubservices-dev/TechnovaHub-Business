import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { attributeKey, changedGoogleValues, googleValueFromAttribute, normalizeGoogleAttributes, updateAttributeValue } from '../src/utils/attributeValues.js';

const source = fs.readFileSync(new URL('../src/pages/AttributesSyncPage.jsx', import.meta.url), 'utf8');

test('Attributes UI uses connected locations and dynamic Google metadata', () => {
  assert.match(source, /googleLocations/);
  assert.match(source, /Google-supported attributes/);
  assert.match(source, /Sync to Google/);
  assert.match(source, /valueType/);
  assert.match(source, /Save internally/);
  assert.match(source, /attributes-location-card/);
  assert.match(source, /google-attributes-grid/);
  assert.match(source, /attributes-actions/);
});

test('Google attribute values update independently by normalized resource name', () => {
  const first = updateAttributeValue({}, 'has_wheelchair_accessible_seating', true);
  const second = updateAttributeValue(first, 'attributes/wi_fi', ['free_wi_fi']);
  assert.equal(attributeKey('has_wheelchair_accessible_seating'), 'attributes/has_wheelchair_accessible_seating');
  assert.equal(first['attributes/has_wheelchair_accessible_seating'], true);
  assert.equal(first['attributes/wi_fi'], undefined);
  assert.deepEqual(second['attributes/wi_fi'], ['free_wi_fi']);
  assert.equal(second['attributes/has_wheelchair_accessible_seating'], true);
  const unchecked = updateAttributeValue(second, 'attributes/has_wheelchair_accessible_seating', false);
  assert.equal(unchecked['attributes/has_wheelchair_accessible_seating'], false);
  assert.deepEqual(unchecked['attributes/wi_fi'], ['free_wi_fi']);
});

test('Google values are normalized by metadata type without cross-attribute selection', () => {
  assert.equal(googleValueFromAttribute({ name: 'attributes/a', values: [false] }, { valueType: 'BOOLEAN' }), false);
  assert.equal(googleValueFromAttribute({ name: 'attributes/b', values: [true] }, { valueType: 'BOOLEAN' }), true);
  assert.deepEqual(googleValueFromAttribute({ name: 'attributes/c', values: [false] }, { valueType: 'URL' }), '');
  assert.equal(googleValueFromAttribute({ name: 'attributes/d', uriValues: [{ uri: 'https://example.test' }] }, { valueType: 'URL' }), 'https://example.test');
  assert.deepEqual(googleValueFromAttribute({ name: 'attributes/e', repeatedEnumValue: { setValues: ['one', 'two'] } }, { valueType: 'REPEATED_ENUM' }), ['one', 'two']);
  assert.deepEqual(normalizeGoogleAttributes([
    { name: 'attributes/facebook', values: [true] },
    { name: 'attributes/has_wheelchair_accessible_seating', values: [true] },
    { name: 'attributes/instagram', uriValues: [{ uri: 'https://instagram.com/example' }] },
  ], [
    { attributeId: 'attributes/facebook', valueType: 'URL' },
    { attributeId: 'attributes/has_wheelchair_accessible_seating', valueType: 'BOOLEAN' },
    { attributeId: 'attributes/instagram', valueType: 'URI' },
  ]), {
    'attributes/facebook': '',
    'attributes/has_wheelchair_accessible_seating': true,
    'attributes/instagram': 'https://instagram.com/example',
  });
});

test('Attributes page keeps internal save separate from Google sync confirmation', () => {
  assert.match(source, /Saved internally\. Google was not changed/);
  assert.match(source, /window\.confirm/);
  assert.match(source, /Sync to Google/);
});

test('Only explicitly changed Google values are selected for synchronization', () => {
  assert.deepEqual(changedGoogleValues({ 'attributes/a': true, 'attributes/b': false, 'attributes/c': ['x'] }, { 'attributes/a': false, 'attributes/b': false, 'attributes/c': ['x'] }), { 'attributes/a': true });
});
