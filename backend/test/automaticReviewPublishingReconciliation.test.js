import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import AutomaticReviewPublishingOperation from '../models/AutomaticReviewPublishingOperation.js';
import GoogleReview from '../models/GoogleReview.js';
import GoogleConnection from '../models/GoogleConnection.js';
import ReviewReplyDraft from '../models/ReviewReplyDraft.js';
import { reconcileUncertainAutomaticReviewReply } from '../services/automaticReviewPublishingService.js';

const workspace = new mongoose.Types.ObjectId();
const connectionId = new mongoose.Types.ObjectId();
const operationId = new mongoose.Types.ObjectId();
const draftId = new mongoose.Types.ObjectId();
const chain = (value) => ({ select() { return this; }, lean: async () => value });

function fixture() {
  return {
    operation: { _id: operationId, workspace, googleConnection: connectionId, accountId: 'account', locationId: 'location', reviewId: 'review', draft: draftId, status: 'UNCERTAIN', attemptCount: 3, reconciliationAttemptCount: 1 },
    review: { workspace, googleConnection: connectionId, accountId: 'account', locationId: 'location', reviewId: 'review' },
    connection: { _id: connectionId, workspace, user: 'google-user', credentials: { encrypted: true }, reconnectRequired: false, disconnectPending: false },
    draft: { _id: draftId, workspace, googleConnection: connectionId, generatedReply: 'Thanks for visiting.' },
  };
}

function mockModels(t, values, updates) {
  t.mock.method(AutomaticReviewPublishingOperation, 'findOne', (filter) => { assert.equal(String(filter.workspace), String(values.operation.workspace)); return chain(values.operation); });
  t.mock.method(GoogleReview, 'findOne', (filter) => { assert.equal(String(filter.googleConnection), String(values.operation.googleConnection)); assert.equal(filter.accountId, values.operation.accountId); return chain(String(values.review.googleConnection) === String(values.operation.googleConnection) ? values.review : null); });
  t.mock.method(GoogleConnection, 'findOne', (filter) => { assert.equal(String(filter._id), String(values.operation.googleConnection)); return { select: () => chain(values.connection) }; });
  t.mock.method(ReviewReplyDraft, 'findOne', (filter) => { assert.equal(String(filter.googleConnection), String(values.operation.googleConnection)); return chain(values.draft); });
  t.mock.method(ReviewReplyDraft, 'updateOne', async (filter, update) => { updates.push({ model: 'draft', filter, update }); return { acknowledged: true }; });
  t.mock.method(AutomaticReviewPublishingOperation, 'updateOne', async (filter, update) => { updates.push({ model: 'operation', filter, update }); return { acknowledged: true }; });
}

test('UNCERTAIN reconciliation confirms a matching Google reply without another write', async (t) => {
  const values = fixture();
  const updates = [];
  mockModels(t, values, updates);
  let writes = 0;
  const result = await reconcileUncertainAutomaticReviewReply({ operationId, workspaceId: workspace, connectionService: { withAccessToken: async (_user, fn) => fn('token') }, reviews: { get: async () => ({ reviewReply: { comment: values.draft.generatedReply } }), updateReply: async () => { writes += 1; } } });
  assert.equal(result.status, 'PUBLISHED');
  assert.equal(writes, 0);
  assert.ok(updates.some(({ model, update }) => model === 'operation' && update.$set.status === 'PUBLISHED'));
  assert.equal(values.operation.attemptCount, 3);
});

test('UNCERTAIN reconciliation remains unresolved when Google has no reply and releases only its lease', async (t) => {
  const values = fixture();
  const updates = [];
  mockModels(t, values, updates);
  const result = await reconcileUncertainAutomaticReviewReply({ operationId, workspaceId: workspace, connectionService: { withAccessToken: async (_user, fn) => fn('token') }, reviews: { get: async () => ({ name: 'review' }) } });
  assert.deepEqual(result, { status: 'UNCERTAIN', reasonCode: 'reply_not_confirmed' });
  assert.equal(updates.filter(({ model }) => model === 'draft').length, 0);
  assert.ok(updates.some(({ model, update }) => model === 'operation' && update.$unset?.reconciliationLeaseUntil === 1));
  assert.equal(values.operation.attemptCount, 3);
});

test('UNCERTAIN reconciliation blocks a conflicting existing Google reply without writing', async (t) => {
  const values = fixture();
  const updates = [];
  mockModels(t, values, updates);
  let writes = 0;
  const result = await reconcileUncertainAutomaticReviewReply({ operationId, workspaceId: workspace, connectionService: { withAccessToken: async (_user, fn) => fn('token') }, reviews: { get: async () => ({ reviewReply: { comment: 'Different reply' } }), updateReply: async () => { writes += 1; } } });
  assert.deepEqual(result, { status: 'BLOCKED', reasonCode: 'conflicting_existing_reply' });
  assert.equal(writes, 0);
  assert.ok(updates.some(({ model, update }) => model === 'operation' && update.$set.status === 'BLOCKED'));
});

test('UNCERTAIN reconciliation is connection-scoped and does not cross a workspace connection', async (t) => {
  const values = fixture();
  values.review.googleConnection = new mongoose.Types.ObjectId();
  const updates = [];
  mockModels(t, values, updates);
  const result = await reconcileUncertainAutomaticReviewReply({ operationId, workspaceId: workspace, connectionService: { withAccessToken: async (_user, fn) => fn('token') }, reviews: { get: async () => ({ reviewReply: { comment: 'wrong connection' } }) } });
  assert.deepEqual(result, { status: 'UNCERTAIN', reasonCode: 'reconciliation_unavailable' });
  assert.equal(updates.filter(({ model }) => model === 'draft').length, 0);
});
