import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('business profile editor uses the selected scoped target and explicit confirmation', () => {
  const source = fs.readFileSync(new URL('../src/components/BusinessProfileEditor.jsx', import.meta.url), 'utf8');
  assert.match(source, /googleApi\.location\(target, selectedConnectionId/);
  assert.match(source, /confirmed: true/);
  assert.match(source, /Save profile changes/);
  assert.match(source, /profile-description/);
});

test('profile API route is location-scoped and uses the selected connection', () => {
  const source = fs.readFileSync(new URL('../src/services/api.js', import.meta.url), 'utf8');
  assert.match(source, /businesses\/\$\{target\.business\.id\}\/accounts/);
  assert.match(source, /params: \{ connectionId \}/);
});
