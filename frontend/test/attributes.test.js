import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { attributeKey, updateAttributeValue } from '../src/utils/attributeValues.js';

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

test('Attributes page keeps internal save separate from Google sync confirmation', () => {
  assert.match(source, /Saved internally\. Google was not changed/);
  assert.match(source, /window\.confirm/);
  assert.match(source, /Sync to Google/);
});
