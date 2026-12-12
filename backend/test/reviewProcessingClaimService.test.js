import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import ReviewProcessingClaim from '../models/ReviewProcessingClaim.js';
import { acquireReviewProcessingClaim, acquireReviewProcessingClaimResult, finishReviewProcessingClaim, renewReviewProcessingClaim } from '../services/reviewProcessingClaimService.js';

const identity = { workspace: '507f1f77bcf86cd799439401', accountId: 'account', locationId: 'location', reviewId: 'review', operationVersion: 'v1' };

test('processing claim identity is unique and concurrent local claims have one winner', async (t) => {
  const previous = mongoose.connection.readyState;
  mongoose.connection.readyState = 0;
  t.after(() => { mongoose.connection.readyState = previous; });
  const [first, second] = await Promise.all([
    acquireReviewProcessingClaim(identity, { owner: 'worker-a', ttlMs: 1000 }),
    acquireReviewProcessingClaim(identity, { owner: 'worker-b', ttlMs: 1000 }),
  ]);
  assert.equal(Boolean(first) !== Boolean(second), true);
  const winner = first || second;
  assert.equal(await finishReviewProcessingClaim({ ...winner, owner: 'other-worker' }, 'GENERATED'), false);
  assert.equal(await renewReviewProcessingClaim(winner, 1000), true);
  assert.equal(await finishReviewProcessingClaim(winner, 'GENERATED'), true);
  const schemaIndexes = ReviewProcessingClaim.schema.indexes().map(([fields, options]) => ({ fields, unique: options.unique }));
  assert.ok(schemaIndexes.some(({ fields, unique }) => unique && fields.operationKey === 1));
});

test('an active claim is reported as temporary contention and can be retried after lease expiry', async (t) => {
  const previous = mongoose.connection.readyState;
  mongoose.connection.readyState = 0;
  t.after(() => { mongoose.connection.readyState = previous; });
  const scoped = { ...identity, reviewId: 'contention-review', googleConnection: 'connection-a' };
  const held = await acquireReviewProcessingClaim(scoped, { owner: 'worker-a', ttlMs: 100 });
  const busy = await acquireReviewProcessingClaimResult(scoped, { owner: 'worker-b' });
  assert.equal(busy.claim, null);
  assert.equal(busy.contention, true);
  assert.equal(busy.retryAt.getTime(), held.claimExpiresAt.getTime());
  await new Promise((resolve) => setTimeout(resolve, 110));
  const recovered = await acquireReviewProcessingClaimResult(scoped, { owner: 'worker-b' });
  assert.ok(recovered.claim);
  assert.equal(recovered.contention, false);
  assert.equal(await finishReviewProcessingClaim(recovered.claim, 'GENERATED'), true);
});

test('expired claims can be recovered and stale owners cannot finish the replacement', async (t) => {
  const previous = mongoose.connection.readyState;
  mongoose.connection.readyState = 0;
  t.after(() => { mongoose.connection.readyState = previous; });
  const first = await acquireReviewProcessingClaim({ ...identity, reviewId: 'expired-review' }, { owner: 'worker-a', ttlMs: 1 });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const replacement = await acquireReviewProcessingClaim({ ...identity, reviewId: 'expired-review' }, { owner: 'worker-b', ttlMs: 1000 });
  assert.ok(replacement);
  assert.equal(await finishReviewProcessingClaim(first, 'FAILED'), false);
  assert.equal(await finishReviewProcessingClaim(replacement, 'GENERATED'), true);
});

function mockDuplicateKeyLookup(t, persisted) {
  t.mock.method(ReviewProcessingClaim, 'findOneAndUpdate', () => ({ lean: async () => {
    throw Object.assign(new Error('duplicate key'), {
      code: 11000,
      keyPattern: { workspace: 1, accountId: 1, locationId: 1, reviewId: 1, operationVersion: 1 },
    });
  } }));
  t.mock.method(ReviewProcessingClaim, 'findOne', () => ({ select: () => ({ lean: async () => persisted }) }));
}

test('duplicate-key active PROCESSING claims are temporary contention', async (t) => {
  const previous = mongoose.connection.readyState;
  mongoose.connection.readyState = 1;
  t.after(() => { mongoose.connection.readyState = previous; });
  const diagnostics = [];
  t.mock.method(console, 'warn', (...args) => { diagnostics.push(args); });
  const future = new Date(Date.now() + 60_000);
  mockDuplicateKeyLookup(t, { status: 'PROCESSING', claimExpiresAt: future });
  const result = await acquireReviewProcessingClaimResult({ ...identity, reviewId: 'duplicate-active' }, { owner: 'worker-b' });
  assert.equal(result.claim, null);
  assert.equal(result.contention, true);
  assert.equal(result.retryAt.getTime(), future.getTime());
  assert.equal(diagnostics[0][1].classification, 'temporary_contention');
});

test('duplicate-key RECOVERABLE claims with a future retry time are temporary contention', async (t) => {
  const previous = mongoose.connection.readyState;
  mongoose.connection.readyState = 1;
  t.after(() => { mongoose.connection.readyState = previous; });
  const future = new Date(Date.now() + 60_000);
  mockDuplicateKeyLookup(t, { status: 'RECOVERABLE', nextRetryAt: future });
  const result = await acquireReviewProcessingClaimResult({ ...identity, reviewId: 'duplicate-retry-window' }, { owner: 'worker-b' });
  assert.equal(result.claim, null);
  assert.equal(result.contention, true);
  assert.equal(result.retryAt.getTime(), future.getTime());
});

test('duplicate-key retry dates serialized as strings are normalized safely', async (t) => {
  const previous = mongoose.connection.readyState;
  mongoose.connection.readyState = 1;
  t.after(() => { mongoose.connection.readyState = previous; });
  const future = new Date(Date.now() + 60_000);
  mockDuplicateKeyLookup(t, { status: 'RECOVERABLE', nextRetryAt: future.toISOString() });
  const result = await acquireReviewProcessingClaimResult({ ...identity, reviewId: 'duplicate-serialized-retry' }, { owner: 'worker-b' });
  assert.equal(result.claim, null);
  assert.equal(result.contention, true);
  assert.ok(result.retryAt instanceof Date);
  assert.equal(result.retryAt.getTime(), future.getTime());
});

test('duplicate-key terminal and expired claims preserve non-contention behavior', async (t) => {
  const previous = mongoose.connection.readyState;
  mongoose.connection.readyState = 1;
  t.after(() => { mongoose.connection.readyState = previous; });
  const cases = [
    ['recoverable-retry-passed', { status: 'RECOVERABLE', nextRetryAt: new Date(Date.now() - 1) }],
    ['expired-processing', { status: 'PROCESSING', claimExpiresAt: new Date(Date.now() - 1) }],
    ['terminal-generated', { status: 'GENERATED' }],
    ['missing-claim', null],
  ];
  for (const [reviewId, persisted] of cases) {
    mockDuplicateKeyLookup(t, persisted);
    const result = await acquireReviewProcessingClaimResult({ ...identity, reviewId }, { owner: 'worker-b' });
    assert.equal(result.claim, null);
    assert.equal(result.contention, false);
    assert.equal(result.retryAt, undefined);
  }
});
