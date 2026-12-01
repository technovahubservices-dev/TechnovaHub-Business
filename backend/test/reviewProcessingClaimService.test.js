import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import ReviewProcessingClaim from '../models/ReviewProcessingClaim.js';
import { acquireReviewProcessingClaim, finishReviewProcessingClaim, renewReviewProcessingClaim } from '../services/reviewProcessingClaimService.js';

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
