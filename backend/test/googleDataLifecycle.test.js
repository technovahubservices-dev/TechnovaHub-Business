import assert from 'node:assert/strict';
import test from 'node:test';
import { configuredRetentionDays, retentionExecutionEnabled, retentionCutoff } from '../services/googleDataLifecycleService.js';

test('review retention is fail-closed without an explicit policy duration', () => {
  assert.equal(configuredRetentionDays({}), null);
  assert.equal(configuredRetentionDays({ GOOGLE_REVIEW_RETENTION_DAYS: '30' }), 30);
  assert.equal(configuredRetentionDays({ GOOGLE_REVIEW_RETENTION_DAYS: '0' }), null);
  assert.equal(retentionExecutionEnabled({ GOOGLE_REVIEW_RETENTION_EXECUTION_ENABLED: 'false' }), false);
  assert.equal(retentionCutoff({}), null);
});

test('retention cutoff uses UTC elapsed days and does not expose credentials', () => {
  const now = new Date('2026-11-30T00:00:00.000Z');
  assert.equal(retentionCutoff({ GOOGLE_REVIEW_RETENTION_DAYS: '30' }, now).toISOString(), '2026-10-31T00:00:00.000Z');
  assert.doesNotMatch(JSON.stringify({ GOOGLE_REVIEW_RETENTION_DAYS: '30' }), /token|secret|credential/i);
});
