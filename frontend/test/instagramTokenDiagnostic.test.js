import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';

const api = await fs.readFile(new URL('../src/services/api.js', import.meta.url), 'utf8');
const component = await fs.readFile(new URL('../src/components/InstagramConnection.jsx', import.meta.url), 'utf8');

test('Instagram diagnostic uses the authenticated API client with both account identifiers', () => {
  assert.match(api, /diagnostic: async \(connectionId, instagramAccountId\) => \(await api\.get\('\/instagram\/connection\/diagnostic', \{ params: \{ connectionId, instagramAccountId \} \}\)\)\.data/);
  assert.match(component, /instagramApi\.diagnostic\(connection\.connectionId, connection\.instagramAccountId\)/);
  assert.doesNotMatch(component, /localStorage|sessionStorage|Authorization|accessToken|appSecret/);
});

test('Instagram diagnostic UI is restricted to business owners and administrators and renders sanitized fields', () => {
  assert.match(component, /\['business_owner', 'administrator'\]\.includes\(user\?\.role\)/);
  assert.match(component, /canDiagnose &&/);
  assert.match(component, /diagnostic\.token\?\.isValid/);
  assert.match(component, /diagnostic\.token\?\.requiredPermissions/);
  assert.match(component, /diagnostic\.connection\?\.instagramAccountId/);
  assert.doesNotMatch(component, /diagnostic\.token\?\.accessToken|diagnostic\.token\?\.appSecret|JSON\.stringify\(diagnostic\)/);
});
