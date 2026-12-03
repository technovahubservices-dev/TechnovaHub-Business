import assert from 'node:assert/strict';
import test from 'node:test';
import ReviewReplyDraft from '../models/ReviewReplyDraft.js';
import AutomaticReviewPublishingOperation from '../models/AutomaticReviewPublishingOperation.js';
import ReviewProcessingClaim from '../models/ReviewProcessingClaim.js';
import { executeGeneratedDraftReset, previewGeneratedDraftReset } from '../services/reviewDraftResetService.js';

const workspace = '507f1f77bcf86cd799439701';
const scope = { workspace, connectionId: '507f1f77bcf86cd799439702', accountId: 'account', locationId: 'location' };
const chain = (value) => ({ select: () => ({ sort: () => ({ lean: async () => value }), lean: async () => value }), lean: async () => value });

test('draft reset is isolated and protects publishing operations', async (t) => {
  let deletedFilter;
  t.mock.method(AutomaticReviewPublishingOperation, 'find', (filter) => { assert.equal(String(filter.workspace), workspace); assert.deepEqual(filter.status.$in, ['READY', 'RESERVED', 'PUBLISHED', 'UNCERTAIN']); return chain([{ draft: 'protected-draft' }]); });
  t.mock.method(ReviewProcessingClaim, 'find', () => chain([{ draft: 'active-claim-draft' }]));
  t.mock.method(ReviewReplyDraft, 'find', (filter) => { assert.equal(String(filter.workspace), workspace); assert.equal(filter.googleConnection, scope.connectionId); assert.equal(filter.status, 'GENERATED'); assert.deepEqual(filter._id.$nin, ['protected-draft', 'active-claim-draft']); return chain([{ _id: 'resettable-draft', reviewId: 'google-review' }]); });
  t.mock.method(ReviewReplyDraft, 'countDocuments', async () => 1);
  t.mock.method(ReviewReplyDraft, 'deleteMany', async (filter) => { deletedFilter = filter; return { deletedCount: 1 }; });
  const preview = await previewGeneratedDraftReset(scope);
  assert.equal(preview.count, 1);
  const result = await executeGeneratedDraftReset(scope, { confirmed: true, expectedCount: preview.count });
  assert.equal(result.deletedCount, 1);
  assert.deepEqual(deletedFilter._id.$nin, ['protected-draft', 'active-claim-draft']);
});

test('reset requires confirmation and refuses a stale preview', async (t) => {
  t.mock.method(AutomaticReviewPublishingOperation, 'find', () => chain([]));
  t.mock.method(ReviewProcessingClaim, 'find', () => chain([]));
  t.mock.method(ReviewReplyDraft, 'countDocuments', async () => 2);
  const missing = await executeGeneratedDraftReset(scope, { confirmed: false, expectedCount: 2 });
  assert.equal(missing.code, 'confirmation_required');
  const stale = await executeGeneratedDraftReset(scope, { confirmed: true, expectedCount: 1 });
  assert.equal(stale.code, 'preview_changed');
  assert.equal(stale.count, 2);
});
