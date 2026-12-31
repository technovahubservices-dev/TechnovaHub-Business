import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const panel = await fs.readFile(new URL('../src/components/GooglePostAutomationPanel.jsx', import.meta.url), 'utf8');
const api = await fs.readFile(new URL('../src/services/api.js', import.meta.url), 'utf8');

test('weekly automation test button is owner-only and supports both explicitly enabled modes', () => {
  assert.match(panel, /Run Weekly Automation Test/);
  assert.match(panel, /workspaceRole === 'business_owner'/);
  assert.match(panel, /VITE_TECHNOVAHUB_DEV_WEEKLY_AUTOMATION_TEST/);
  assert.match(panel, /VITE_TECHNOVAHUB_PROD_WEEKLY_AUTOMATION_TEST/);
  assert.match(panel, /state\.weeklyTesting/);
  assert.match(panel, /window\.confirm\(/);
  assert.match(panel, /developmentWeeklyAutomationTestEnabled \|\| productionWeeklyAutomationTestEnabled/);
  assert.match(panel, /productionWeeklyAutomationTestEnabled\s*\n?\s*\?/);
  assert.doesNotMatch(panel, /productionWeeklyAutomationTestEnabled\s*=\s*import\.meta\.env\.DEV/);
  assert.match(panel, /auto-approve only this test draft/);
  assert.match(panel, /provider publication is not yet confirmed/);
  assert.match(panel, /await load\(\)/);
  assert.match(api, /runWeeklyAutomationTest: async \(input\) => \(await api\.post\('\/google-post-generation\/run-weekly-automation-test'/);
  assert.match(api, /runProductionWeeklyAutomationTest: async \(input\) => \(await api\.post\('\/google-post-generation\/run-production-weekly-automation-test'/);
});

test('production mode is not gated by import.meta.env.DEV while development mode remains explicitly development-only', () => {
  assert.match(panel, /const developmentWeeklyAutomationTestEnabled = import\.meta\.env\.DEV\s*\n\s*&&/);
  assert.match(panel, /const productionWeeklyAutomationTestEnabled = import\.meta\.env\.VITE_TECHNOVAHUB_PROD_WEEKLY_AUTOMATION_TEST === 'true';/);
  assert.match(panel, /productionWeeklyAutomationTestEnabled\s*\n?\s*\? await googlePostAutomationApi\.runProductionWeeklyAutomationTest\(scope\)/);
  assert.match(panel, /: await googlePostAutomationApi\.runWeeklyAutomationTest\(scope\)/);
});
