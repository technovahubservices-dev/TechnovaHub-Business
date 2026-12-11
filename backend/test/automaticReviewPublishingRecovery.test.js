import assert from 'node:assert/strict';
import test from 'node:test';
import AutomaticReviewPublishingOperation from '../models/AutomaticReviewPublishingOperation.js';
import { recoverAutomaticReviewPublishingOperations } from '../services/automaticReviewPublishingRecoveryService.js';

const chain = (value) => ({ select() { return this; }, sort() { return this; }, limit() { return this; }, lean: async () => value });

test('recovery requeues READY operations and schedules read-only reconciliation for UNCERTAIN operations', async (t) => {
  const ready = { _id: 'ready-op', workspace: 'workspace-a', status: 'READY', attemptCount: 0 };
  const uncertain = { _id: 'uncertain-op', workspace: 'workspace-a', status: 'UNCERTAIN', attemptCount: 1 };
  t.mock.method(AutomaticReviewPublishingOperation, 'find', () => chain([ready, uncertain]));
  const jobs = new Map();
  const added = [];
  const queue = { getJob: async (id) => jobs.get(id) ?? null, add: async (name, data, options) => { added.push({ name, data, options }); const job = { id: options.jobId, getState: async () => 'waiting' }; jobs.set(options.jobId, job); return job; } };
  const result = await recoverAutomaticReviewPublishingOperations({ queue });
  assert.deepEqual(result, { ready: 1, uncertain: 1, queued: 1, reconciliations: 1 });
  assert.equal(added.filter((item) => item.name === 'AUTOMATIC_REVIEW_PUBLISH').length, 1);
  assert.equal(added.filter((item) => item.name === 'AUTOMATIC_REVIEW_PUBLISH_RECONCILE').length, 1);
});
