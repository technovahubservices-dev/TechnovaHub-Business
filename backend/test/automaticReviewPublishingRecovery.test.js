import assert from 'node:assert/strict';
import test from 'node:test';
import AutomaticReviewPublishingOperation from '../models/AutomaticReviewPublishingOperation.js';
import { recoverAutomaticReviewPublishingOperations } from '../services/automaticReviewPublishingRecoveryService.js';
import mongoose from 'mongoose';

const chain = (value) => ({ select() { return this; }, sort() { return this; }, limit() { return this; }, lean: async () => value });

test('recovery requeues READY operations and schedules read-only reconciliation for UNCERTAIN operations', async (t) => {
  const workspace = new mongoose.Types.ObjectId();
  const ready = { _id: new mongoose.Types.ObjectId(), workspace, status: 'READY', attemptCount: 0 };
  const uncertain = { _id: new mongoose.Types.ObjectId(), workspace, status: 'UNCERTAIN', attemptCount: 1, reconciliationAttemptCount: 0 };
  t.mock.method(AutomaticReviewPublishingOperation, 'find', () => chain([ready, uncertain]));
  t.mock.method(AutomaticReviewPublishingOperation, 'findOneAndUpdate', (_filter, update) => chain({ ...uncertain, reconciliationAttemptCount: update.$inc.reconciliationAttemptCount, reconciliationLeaseUntil: update.$set.reconciliationLeaseUntil }));
  const jobs = new Map();
  const added = [];
  const queue = { getJob: async (id) => jobs.get(id) ?? null, add: async (name, data, options) => { added.push({ name, data, options }); const job = { id: options.jobId, getState: async () => 'waiting' }; jobs.set(options.jobId, job); return job; } };
  const result = await recoverAutomaticReviewPublishingOperations({ queue });
  assert.deepEqual(result, { ready: 1, uncertain: 1, queued: 1, reconciliations: 1, reconciliationExhausted: 0 });
  assert.equal(added.filter((item) => item.name === 'AUTOMATIC_REVIEW_PUBLISH').length, 1);
  assert.equal(added.filter((item) => item.name === 'AUTOMATIC_REVIEW_PUBLISH_RECONCILE').length, 1);
});

test('recovery does not enqueue after the persisted reconciliation budget is exhausted', async (t) => {
  const workspace = new mongoose.Types.ObjectId();
  const operation = { _id: new mongoose.Types.ObjectId(), workspace, status: 'UNCERTAIN', reconciliationAttemptCount: 3, reconciliationLeaseUntil: new Date(0) };
  t.mock.method(AutomaticReviewPublishingOperation, 'find', () => chain([operation]));
  let exhaustedUpdate;
  t.mock.method(AutomaticReviewPublishingOperation, 'findOne', () => ({ select: () => ({ lean: async () => operation }) }));
  let updateCalls = 0;
  t.mock.method(AutomaticReviewPublishingOperation, 'findOneAndUpdate', (_filter, update) => {
    updateCalls += 1;
    if (updateCalls === 1) return chain(null);
    exhaustedUpdate = update;
    return chain({ ...operation, ...update.$set });
  });
  const added = [];
  const queue = { getJob: async () => null, add: async (...args) => { added.push(args); } };
  const result = await recoverAutomaticReviewPublishingOperations({ queue, maximumReconciliationAttempts: 3 });
  assert.equal(result.reconciliations, 0);
  assert.equal(result.reconciliationExhausted, 1);
  assert.equal(added.length, 0);
  assert.equal(exhaustedUpdate.$set.errorCode, 'reconciliation_exhausted');
});

test('recovery fences an expired publication lease and queues only reconciliation', async (t) => {
  const operation = { _id: new mongoose.Types.ObjectId(), workspace: new mongoose.Types.ObjectId(), status: 'RESERVED', attemptCount: 1, reservationToken: 'old-lease' };
  t.mock.method(AutomaticReviewPublishingOperation, 'find', (filter) => {
    assert.equal(filter.$or[1].status, 'RESERVED');
    assert.deepEqual(filter.$or[1].attemptCount, { $gt: 0 });
    return chain([operation]);
  });
  t.mock.method(AutomaticReviewPublishingOperation, 'findOneAndUpdate', (filter, update) => {
    assert.equal(filter.workspace, operation.workspace);
    if (filter.status === 'RESERVED') {
      assert.equal(filter.reservationToken, 'old-lease');
      assert.ok(filter.reservationExpiresAt.$lte instanceof Date);
      assert.equal(update.$set.status, 'UNCERTAIN');
      assert.equal(update.$inc, undefined);
      return chain({ ...operation, status: 'UNCERTAIN' });
    }
    assert.equal(filter.status, 'UNCERTAIN');
    assert.deepEqual(update.$inc, { reconciliationAttemptCount: 1 });
    return chain(operation);
  });
  const jobs = [];
  const result = await recoverAutomaticReviewPublishingOperations({
    queue: { getJob: async () => null, add: async (name) => jobs.push(name) },
  });
  assert.deepEqual(jobs, ['AUTOMATIC_REVIEW_PUBLISH_RECONCILE']);
  assert.equal(result.reconciliations, 1);
  assert.equal(result.queued, 0);
});

test('concurrent-style recovery claims only one reconciliation while its lease is active', async (t) => {
  const workspace = new mongoose.Types.ObjectId();
  const operation = { _id: new mongoose.Types.ObjectId(), workspace, status: 'UNCERTAIN', reconciliationAttemptCount: 0 };
  t.mock.method(AutomaticReviewPublishingOperation, 'find', () => chain([operation]));
  let claims = 0;
  t.mock.method(AutomaticReviewPublishingOperation, 'findOneAndUpdate', () => {
    claims += 1;
    return chain(claims === 1 ? { ...operation, reconciliationAttemptCount: 1, reconciliationLeaseUntil: new Date(Date.now() + 300_000) } : null);
  });
  t.mock.method(AutomaticReviewPublishingOperation, 'findOne', () => ({ select: () => ({ lean: async () => ({ ...operation, reconciliationAttemptCount: 1, reconciliationLeaseUntil: new Date(Date.now() + 300_000) }) }) }));
  const added = [];
  const queue = { getJob: async () => null, add: async (...args) => { added.push(args); } };
  const first = await recoverAutomaticReviewPublishingOperations({ queue });
  const second = await recoverAutomaticReviewPublishingOperations({ queue });
  assert.equal(first.reconciliations, 1);
  assert.equal(second.reconciliations, 0);
  assert.equal(added.length, 1);
});
