import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const panel = await fs.readFile(new URL('../src/components/GooglePostAutomationPanel.jsx', import.meta.url), 'utf8');
const api = await fs.readFile(new URL('../src/services/api.js', import.meta.url), 'utf8');

test('weekly recovery button is owner/admin gated and calls the guarded endpoint with a computed slot key', () => {
  assert.match(panel, /Retry Failed Weekly Generation/);
  assert.match(panel, /\['business_owner', 'administrator'\]\.includes\(workspaceRole\)/);
  assert.match(panel, /generationSlotKeyFor\(scope\)/);
  assert.match(panel, /failedWeeklyRecoveryGenerationAt = '2026-12-31T06:41:00\.000Z'/);
  assert.match(panel, /failedWeeklyRecoveryScheduledAt = '2026-12-31T06:56:00\.000Z'/);
  assert.match(panel, /new Date\(failedWeeklyRecoveryScheduledAt\)\.toISOString\(\)/);
  assert.match(panel, /window\.confirm\(/);
  assert.match(panel, /state\.recovering/);
  assert.match(api, /retryFailedWeeklyGeneration: async \(input\) => \(await api\.post\('\/google-post-generation\/weekly-recovery\/dec-31-2026'/);
});
