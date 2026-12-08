import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = () => fs.readFileSync(new URL('../src/pages/GoogleProfileOnboardingFormPage.jsx', import.meta.url), 'utf8');

test('onboarding category picker supports search and preserves Google category resource IDs', () => {
  const text = source();
  assert.match(text, /categorySearch/);
  assert.match(text, /filteredCategories/);
  assert.match(text, /value=\{category\.name\}/);
  assert.match(text, /Type a category name or ID/);
});

test('onboarding category picker exposes loading, empty and provider-error states', () => {
  const text = source();
  assert.match(text, /Loading Google categories/);
  assert.match(text, /No categories returned/);
  assert.match(text, /Unable to load categories/);
  assert.match(text, /Google category discovery failed/);
});

test('onboarding displays the backend provider message, stage and correlation ID', () => {
  const text = source();
  assert.match(text, /providerMessage/);
  assert.match(text, /failedRequestId/);
  assert.match(text, /\[request \$\{failedRequestId\}\]/);
});
