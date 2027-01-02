import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const page = await fs.readFile(new URL('../src/pages/CreativeTestingPage.jsx', import.meta.url), 'utf8');
const nav = await fs.readFile(new URL('../src/layouts/navigation.js', import.meta.url), 'utf8');
const app = await fs.readFile(new URL('../src/App.jsx', import.meta.url), 'utf8');
const api = await fs.readFile(new URL('../src/services/api.js', import.meta.url), 'utf8');

test('temporary Creative Testing page is wired to the development endpoint', () => {
  assert.match(nav, /Creative Testing/);
  assert.match(nav, /creative-testing/);
  assert.match(nav, /import\.meta\.env\.DEV/);
  assert.match(nav, /VITE_TECHNOVAHUB_DEV_CREATIVE_TESTING === 'true'/);
  assert.match(nav, /VITE_TECHNOVAHUB_PROD_CREATIVE_TESTING === 'true'/);
  assert.doesNotMatch(nav, /adminOnly: creativeTestingProductionEnabled/);
  assert.match(app, /CreativeTestingPage/);
  assert.match(app, /creativeTestingEnabled && <Route path="creative-testing"/);
  assert.match(api, /creativeTestingApi/);
  assert.match(api, /post\('\/creative-testing\/generate'/);
  assert.match(api, /timeout: 180_000/);
  assert.match(api, /timeout: 15_000/);
  assert.match(api, /X-Request-ID/);
  assert.match(page, /Generate Test Content/);
  assert.match(page, /creativeTestingApi\.generate/);
  assert.match(page, /disabled=\{state\.running\}/);
  assert.match(page, /dataUrl/);
assert.match(page, /Download Image/);
assert.match(page, /download=\{state\.result\.image\.filename \|\| 'creative-testing-image\.png'\}/);
});
