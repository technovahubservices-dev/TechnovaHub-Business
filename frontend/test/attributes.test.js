import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync(new URL('../src/pages/AttributesSyncPage.jsx', import.meta.url), 'utf8');

test('Attributes UI uses connected locations and dynamic Google metadata', () => {
  assert.match(source, /googleLocations/);
  assert.match(source, /Google-supported attributes/);
  assert.match(source, /Sync to Google/);
  assert.match(source, /valueType/);
  assert.match(source, /Save internally/);
});
