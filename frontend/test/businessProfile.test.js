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

test('business profiles page links to the scoped location manager for supported edits', () => {
  const source = fs.readFileSync(new URL('../src/pages/BusinessProfilesPage.jsx', import.meta.url), 'utf8');
  assert.match(source, /Open location manager/);
  assert.match(source, /to="\/locations"/);
});

test('business profiles page supports connecting an existing account location without creation matching', () => {
  const source = fs.readFileSync(new URL('../src/pages/BusinessProfilesPage.jsx', import.meta.url), 'utf8');
  assert.match(source, /Connect an existing Google Business Profile/);
  assert.match(source, /useGoogleDirectory\('locations'/);
  assert.match(source, /googlePosts\.link\(\{ business, account, location \}, selectedConnectionId\)/);
  assert.match(source, /Connect selected location/);
});

test('profile onboarding exposes an explicit read-only matching diagnostic action', () => {
  const source = fs.readFileSync(new URL('../src/pages/GoogleProfileOnboardingFormPage.jsx', import.meta.url), 'utf8');
  const api = fs.readFileSync(new URL('../src/services/api.js', import.meta.url), 'utf8');
  assert.match(source, /Run matching diagnostics/);
  assert.match(source, /googleProfileOnboardingApi\.diagnose\(requestInput\(\)\)/);
  assert.match(source, /no profile creation is performed/);
  assert.match(api, /matching-diagnostic/);
});

test('verified profile facts expose read-only fields returned by the Business Information API', () => {
  const source = fs.readFileSync(new URL('../src/components/BusinessProfileFacts.jsx', import.meta.url), 'utf8');
  assert.match(source, /Categories/);
  assert.match(source, /Service area/);
  assert.match(source, /Hours, attributes, appointment links/);
});
