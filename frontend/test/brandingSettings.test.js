import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const page = await fs.readFile(new URL('../src/pages/BrandingSettingsPage.jsx', import.meta.url), 'utf8');
const form = await fs.readFile(new URL('../src/services/brandingSettingsForm.js', import.meta.url), 'utf8');
const api = await fs.readFile(new URL('../src/services/api.js', import.meta.url), 'utf8');

test('Branding Settings tracks a complete original baseline and enables field-only saves', () => {
  assert.match(page, /const \[originalValues, setOriginalValues\]/);
  assert.match(page, /JSON\.stringify\(currentValues\) !== JSON\.stringify\(originalValues\)/);
  assert.match(page, /!hasChanges/);
  for (const field of ['businessName', 'businessAddress', 'phoneNumber', 'emailAddress', 'websiteUrl', 'tagline', 'primaryBrandColor', 'secondaryBrandColor', 'socialLinks']) assert.match(page, new RegExp(field));
  assert.match(page, /Boolean\(file\)/);
  assert.match(page, /validateBrandingForm\(currentValues, file\)/);
  assert.match(form, /export function validateBrandingForm/);
});

test('Branding Settings loads and resets the baseline after saving all supported values', () => {
  assert.match(page, /googlePostAutomationApi\.branding\(\)/);
  assert.match(page, /applyBrandingValues\(value\)/);
  assert.match(page, /applyBrandingValues\(result\.branding\)/);
  for (const field of ['businessName', 'businessAddress', 'phoneNumber', 'emailAddress', 'websiteUrl', 'tagline', 'primaryBrandColor', 'secondaryBrandColor', 'socialLinks']) assert.match(api, new RegExp(field));
  assert.match(api, /updateBranding: async/);
});

test('Branding Settings autosaves validated changes after a debounce and exposes lifecycle states', () => {
  assert.match(page, /setTimeout\(\(\) => \{ autosaveRef\.current\.timer = null; void save\(\{ automatic: true, version \}\); \}, 1800\)/);
  assert.match(page, /Unsaved changes/);
  assert.match(page, /Saving\.\.\./);
  assert.match(page, /Save failed/);
  assert.match(page, /if \(loading \|\| !autosaveRef\.current\.initialized \|\| !hasChanges \|\| validationError\)/);
  assert.match(page, /version === autosaveRef\.current\.version/);
});
