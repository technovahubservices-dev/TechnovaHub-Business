import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { attributeKey, changedGoogleValues, googleValueFromAttribute, isGoogleBooleanChecked, normalizeGoogleAttributes, uniqueGoogleMetadata, updateAttributeValue } from '../src/utils/attributeValues.js';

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
  assert.match(source, /checked={isGoogleBooleanChecked\(value\)}/);
  assert.match(source, /data-attribute-name={key}/);
  assert.match(source, /name={key}/);
  assert.match(source, /\.filter\(\(item\) => !item\.deprecated\)/);
  assert.match(source, /REPEATED_ENUM/);
  assert.match(source, /type === 'URL' || type === 'URI'/);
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

test('Five Google checkboxes change independently across click and deselect interactions', () => {
  const keys = ['attributes/a', 'attributes/b', 'attributes/c', 'attributes/d', 'attributes/e'];
  let values = {};
  const checked = () => keys.filter((key) => isGoogleBooleanChecked(values[key]));
  assert.deepEqual(checked(), []);
  values = updateAttributeValue(values, keys[0], true);
  assert.deepEqual(checked(), [keys[0]]);
  values = updateAttributeValue(values, keys[1], true);
  assert.deepEqual(checked(), [keys[0], keys[1]]);
  values = updateAttributeValue(values, keys[0], false);
  assert.deepEqual(checked(), [keys[1]]);
  assert.deepEqual(keys.map(attributeKey), keys);
});

test('Malformed boolean payloads never render as checked', () => {
  assert.equal(isGoogleBooleanChecked('true'), false);
  assert.equal(isGoogleBooleanChecked('false'), false);
  assert.equal(isGoogleBooleanChecked([]), false);
  assert.equal(isGoogleBooleanChecked({ value: true }), false);
});

test('Rendered metadata has unique resource names and duplicate metadata cannot share a checkbox', () => {
  const metadata = [
    { attributeId: 'attributes/a', valueType: 'BOOLEAN' },
    { attributeId: 'attributes/a', valueType: 'BOOLEAN' },
    { attributeId: 'attributes/b', valueType: 'BOOLEAN' },
    { attributeId: 'attributes/c', valueType: 'BOOLEAN' },
    { attributeId: 'attributes/d', valueType: 'BOOLEAN' },
  ];
  const visible = uniqueGoogleMetadata(metadata);
  assert.deepEqual(visible.map(attributeKey), ['attributes/a', 'attributes/b', 'attributes/c', 'attributes/d']);
  assert.equal(new Set(visible.map(attributeKey)).size, visible.length);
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
