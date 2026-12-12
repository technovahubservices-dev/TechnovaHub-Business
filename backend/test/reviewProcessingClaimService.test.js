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

test('duplicate-key races classify active leases and future retries as temporary contention', async (t) => {
  const previous = mongoose.connection.readyState;
  mongoose.connection.readyState = 1;
  t.after(() => { mongoose.connection.readyState = previous; });
  let persisted = null;
  const diagnostics = [];
  t.mock.method(console, 'warn', (...args) => { diagnostics.push(args); });
  t.mock.method(ReviewProcessingClaim, 'findOneAndUpdate', () => ({ lean: async () => { throw Object.assign(new Error('duplicate key'), { code: 11000, keyPattern: { workspace: 1, accountId: 1, locationId: 1, reviewId: 1, operationVersion: 1 } }); } }));
  t.mock.method(ReviewProcessingClaim, 'findOne', () => ({ select: () => ({ lean: async () => persisted }) }));
  const future = new Date(Date.now() + 60_000);
  const cases = [
    [{ status: 'PROCESSING', claimExpiresAt: future }, true, future],
    [{ status: 'RECOVERABLE', nextRetryAt: future }, true, future],
    [{ status: 'RECOVERABLE', nextRetryAt: new Date(Date.now() - 1) }, false, undefined],
    [{ status: 'PROCESSING', claimExpiresAt: new Date(Date.now() - 1) }, false, undefined],
    [null, false, undefined],
  ];
  for (const [value, contention, retryAt] of cases) {
    persisted = value;
    const result = await acquireReviewProcessingClaimResult({ ...identity, reviewId: 'duplicate-' + (contention ? 'contention' : 'terminal') }, { owner: 'worker-b' });
    assert.equal(result.contention, contention);
    assert.equal(result.claim, null);
    if (retryAt) assert.equal(result.retryAt.getTime(), retryAt.getTime());
    else assert.equal(result.retryAt, undefined);
  }
  const futureRetryDiagnostic = diagnostics.find(([, details]) => details?.persistedStatus === 'RECOVERABLE');
  assert.equal(futureRetryDiagnostic[1].contention, true);
  assert.deepEqual(futureRetryDiagnostic[1].duplicateIndexFields, ['workspace', 'accountId', 'locationId', 'reviewId', 'operationVersion']);
});
