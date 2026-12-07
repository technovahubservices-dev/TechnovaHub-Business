import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('catalog UI clearly labels internal data and exposes product/service actions', () => {
  const source = fs.readFileSync(new URL('../src/pages/CatalogPage.jsx', import.meta.url), 'utf8');
  assert.match(source, /not automatically published to Google/);
  assert.match(source, /catalogApi\.create/);
  assert.match(source, /catalogApi\.remove/);
  assert.match(source, /catalogApi\.googleLocations/);
  assert.match(source, /catalogApi\.syncGoogle/);
  assert.match(source, /Sync to Google/);
  assert.match(source, /selectedLocations/);
});
