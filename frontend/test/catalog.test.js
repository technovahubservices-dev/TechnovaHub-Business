import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('services UI exposes only internal service actions', () => {
  const source = fs.readFileSync(new URL('../src/pages/CatalogPage.jsx', import.meta.url), 'utf8');
  assert.match(source, /not published to Google/);
  assert.match(source, /catalogApi\.create/);
  assert.match(source, /catalogApi\.remove/);
  assert.match(source, /catalogApi\.update/);
  assert.match(source, /catalogApi\.list\('SERVICE'\)/);
  assert.match(source, /Add service/);
  assert.match(source, /Service name/);
  assert.match(source, /Service URL/);
  assert.match(source, /Public HTTPS image URL/);
  assert.match(source, /Edit service/);
  assert.doesNotMatch(source, /Products|product|syncGoogle|googleLocations/);
});
