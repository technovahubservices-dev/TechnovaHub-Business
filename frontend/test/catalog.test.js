import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('services UI exposes service CRUD and the existing Google synchronization action without products', () => {
  const source = fs.readFileSync(new URL('../src/pages/CatalogPage.jsx', import.meta.url), 'utf8');
  const api = fs.readFileSync(new URL('../src/services/api.js', import.meta.url), 'utf8');
  assert.match(source, /linked Google Business Profile locations/);
  assert.match(source, /catalogApi\.create/);
  assert.match(source, /catalogApi\.remove/);
  assert.match(source, /catalogApi\.update/);
  assert.match(source, /catalogApi\.list\('SERVICE'\)/);
  assert.match(source, /catalogApi\.googleLocations/);
  assert.match(source, /catalogApi\.syncGoogle/);
  assert.match(source, /Sync to Google/);
  assert.match(source, /selectedLocations/);
  assert.match(source, /Add service/);
  assert.match(source, /Service name/);
  assert.match(source, /Service URL/);
  assert.match(source, /Public HTTPS image URL/);
  assert.match(source, /Edit service/);
  assert.match(api, /syncGoogle: async \(id, locations\).*\/catalog\/\$\{id\}\/sync-google/);
  assert.doesNotMatch(source, /Products|product/);
});
