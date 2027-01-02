import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const panel = await fs.readFile(new URL('../src/components/GooglePostAutomationPanel.jsx', import.meta.url), 'utf8');
const api = await fs.readFile(new URL('../src/services/api.js', import.meta.url), 'utf8');

test('Posts page does not expose weekly automation test controls', () => {
  assert.doesNotMatch(panel, /Run Weekly Automation Test/);
  assert.doesNotMatch(panel, /VITE_TECHNOVAHUB_DEV_WEEKLY_AUTOMATION_TEST/);
  assert.doesNotMatch(panel, /VITE_TECHNOVAHUB_PROD_WEEKLY_AUTOMATION_TEST/);
  assert.doesNotMatch(panel, /runWeeklyAutomationTest/);
  assert.match(api, /runWeeklyAutomationTest: async \(input\) => \(await api\.post\('\/google-post-generation\/run-weekly-automation-test'/);
  assert.match(api, /runProductionWeeklyAutomationTest: async \(input\) => \(await api\.post\('\/google-post-generation\/run-production-weekly-automation-test'/);
});

test('weekly generation APIs remain available for scheduler infrastructure', () => {
  assert.match(api, /generateWeekly: async/);
  assert.match(api, /runProductionWeeklyAutomationTest: async/);
});
