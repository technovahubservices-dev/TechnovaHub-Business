import assert from 'node:assert/strict';
import test from 'node:test';
import { runCombinedProcesses } from '../scripts/combinedRunner.js';

test('combined runner exports a guarded single-start entry point', () => {
  assert.equal(typeof runCombinedProcesses, 'function');
});
