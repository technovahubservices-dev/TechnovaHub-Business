import assert from 'node:assert/strict';
import test from 'node:test';
import { createCreativeTestingStageLogger } from '../services/creativeTestingDiagnostics.js';

test('Creative Testing stage diagnostics log only safe timing and error metadata', async () => {
  const entries = [];
  const logger = { info: (message, details) => entries.push({ message, details }), warn: (message, details) => entries.push({ message, details }) };
  const diagnostics = createCreativeTestingStageLogger({ logger, requestId: 'request-1' });

  await diagnostics.run('workspace_preferences_loading', async () => 'ok');
  await assert.rejects(() => diagnostics.run('gemini_text_generation', async () => { throw Object.assign(new Error('provider failed'), { code: 'gemini_timeout', status: 504 }); }));

  assert.equal(entries.length, 2);
  assert.equal(entries[0].details.stage, 'workspace_preferences_loading');
  assert.equal(entries[0].details.outcome, 'success');
  assert.equal(entries[1].details.stage, 'gemini_text_generation');
  assert.equal(entries[1].details.code, 'gemini_timeout');
  assert.equal(typeof entries[1].details.durationMs, 'number');
  assert.equal(JSON.stringify(entries).includes('provider failed'), false);
  assert.equal(JSON.stringify(entries).includes('token'), false);
});
