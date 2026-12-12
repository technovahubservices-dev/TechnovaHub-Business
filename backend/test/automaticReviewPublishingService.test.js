import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import Business from '../models/Business.js';
import GoogleReview from '../models/GoogleReview.js';
import GoogleConnection from '../models/GoogleConnection.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import ReviewReplyDraft from '../models/ReviewReplyDraft.js';
import WorkspaceAISettings from '../models/WorkspaceAISettings.js';
import AutomaticReviewPublishingOperation from '../models/AutomaticReviewPublishingOperation.js';
import { publishAutomaticReviewReply } from '../services/automaticReviewPublishingService.js';

const workspace = new mongoose.Types.ObjectId();
const operationId = new mongoose.Types.ObjectId();
const draftId = new mongoose.Types.ObjectId();
const externalReviewId = 'google-review-42';
const connectionId = new mongoose.Types.ObjectId();
const chain = (value) => ({ lean: async () => value });

test('publishes using the external Google review ID and complete location link', async (t) => {
  const previousFlag = process.env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED; process.env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED = 'true'; t.after(() => { if (previousFlag === undefined) delete process.env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED; else process.env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED = previousFlag; });
  const operation = { _id: operationId, workspace, googleConnection: connectionId, accountId: 'acct', locationId: 'loc', reviewId: externalReviewId, draft: draftId, policyVersion: 'v1', status: 'READY', attemptCount: 0 };
  const review = { _id: new mongoose.Types.ObjectId(), workspace, googleConnection: connectionId, accountId: 'acct', locationId: 'loc', reviewId: externalReviewId, rating: 5, reviewText: 'Excellent service.' };
  const draft = { _id: draftId, workspace, accountId: 'acct', locationId: 'loc', reviewId: externalReviewId, status: 'APPROVED', editedReply: 'Thank you.' };
  const settings = { automaticRepliesEnabled: true, reviewReplyMode: 'AUTOMATIC', consentStatus: 'GRANTED', consentAcceptedBy: 'owner', consentAcceptedAt: new Date(), consentVersion: 'v1', eligibleRatings: [4, 5], excludedReviewConditions: [] };
  const connection = { _id: connectionId, workspace, user: 'google-user', credentials: { encrypted: true }, reconnectRequired: false, disconnectPending: false };
  const link = { workspace, googleConnection: connectionId, status: 'linked', accountResource: 'accounts/acct', locationResource: 'accounts/acct/locations/loc' };
  t.mock.method(AutomaticReviewPublishingOperation, 'findOne', () => chain(operation));
  t.mock.method(AutomaticReviewPublishingOperation, 'findOneAndUpdate', () => chain({ ...operation, owner: 'automatic-worker:test', reservationToken: 'reservation' }));
  t.mock.method(AutomaticReviewPublishingOperation, 'updateOne', async () => ({ acknowledged: true }));
  t.mock.method(Business, 'findById', () => ({ select: () => chain({ _id: workspace, owner: 'owner' }) }));
  t.mock.method(GoogleReview, 'findOne', (filter) => { assert.equal(filter.reviewId, externalReviewId); assert.equal(String(filter.googleConnection), String(connectionId)); assert.equal(filter._id, undefined); return chain(review); });
  t.mock.method(ReviewReplyDraft, 'findOne', (filter) => { assert.equal(filter.reviewId, externalReviewId); assert.equal(String(filter.googleConnection), String(connectionId)); return chain(draft); });
  t.mock.method(ReviewReplyDraft, 'updateOne', async () => ({ acknowledged: true }));
  t.mock.method(WorkspaceAISettings, 'findOne', () => chain(settings));
  t.mock.method(GoogleConnection, 'findOne', () => ({ select: () => chain(connection) }));
  t.mock.method(GoogleLocationLink, 'findOne', () => chain(link));
  const calls = [];
  const result = await publishAutomaticReviewReply({ operationId, workspaceId: workspace, connectionService: { withAccessToken: async (_user, fn) => ({ data: await fn('token', {}) }), }, reviews: { get: async (_token, parent, id) => { calls.push(['get', parent, id]); return { name: `accounts/acct/locations/loc/reviews/${externalReviewId}` }; }, updateReply: async (_token, parent, id, text) => { calls.push(['update', parent, id, text]); return { reviewReply: { comment: text } }; } } });
  assert.equal(result.status, 'PUBLISHED');
  assert.deepEqual(calls, [['get', 'accounts/acct/locations/loc', externalReviewId], ['update', 'accounts/acct/locations/loc', externalReviewId, 'Thank you.']]);
  const beforeRevocation = ReviewReplyDraft.updateOne.mock.callCount();
  const blocked = await publishAutomaticReviewReply({
    operationId, workspaceId: workspace,
    connectionService: { withAccessToken: async (_user, fn) => {
      try { return { data: await fn('token') }; } catch (providerError) { return { providerError }; }
    } },
    reviews: {
      get: async () => {
        settings.consentStatus = 'REVOKED';
        return { name: `accounts/acct/locations/loc/reviews/${externalReviewId}` };
      },
      updateReply: async () => { assert.fail('Revoked consent must prevent the PUT'); },
    },
  });
  assert.equal(blocked.status, 'BLOCKED');
  assert.equal(blocked.reasonCode, 'publishing_settings_changed');
  assert.equal(ReviewReplyDraft.updateOne.mock.callCount(), beforeRevocation);
});

test('does not mark a publication successful when Google returns no confirmed reply', async (t) => {
  const previousFlag = process.env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED;
  process.env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED = 'true';
  t.after(() => { if (previousFlag === undefined) delete process.env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED; else process.env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED = previousFlag; });
  const operation = { _id: operationId, workspace, googleConnection: connectionId, accountId: 'acct', locationId: 'loc', reviewId: externalReviewId, draft: draftId, policyVersion: 'v1', status: 'READY', attemptCount: 0 };
  const review = { workspace, googleConnection: connectionId, accountId: 'acct', locationId: 'loc', reviewId: externalReviewId, rating: 5, reviewText: 'Excellent service.' };
  const draft = { _id: draftId, workspace, accountId: 'acct', locationId: 'loc', reviewId: externalReviewId, status: 'APPROVED', generatedReply: 'Thank you.' };
  const settings = { automaticRepliesEnabled: true, reviewReplyMode: 'AUTOMATIC', consentStatus: 'GRANTED', consentAcceptedBy: 'owner', consentAcceptedAt: new Date(), consentVersion: 'v1', eligibleRatings: [4, 5], excludedReviewConditions: [] };
  const operationUpdates = [];
  const draftUpdates = [];
  t.mock.method(AutomaticReviewPublishingOperation, 'findOne', () => chain(operation));
  t.mock.method(AutomaticReviewPublishingOperation, 'findOneAndUpdate', () => chain({ ...operation, owner: 'automatic-worker:test', reservationToken: 'reservation', attemptCount: 1 }));
  t.mock.method(AutomaticReviewPublishingOperation, 'updateOne', async (_filter, update) => { operationUpdates.push(update); return { acknowledged: true }; });
  t.mock.method(Business, 'findById', () => ({ select: () => chain({ _id: workspace, owner: 'owner' }) }));
  t.mock.method(GoogleReview, 'findOne', () => chain(review));
  t.mock.method(ReviewReplyDraft, 'findOne', () => chain(draft));
  t.mock.method(ReviewReplyDraft, 'updateOne', async (_filter, update) => { draftUpdates.push(update); return { acknowledged: true }; });
  t.mock.method(WorkspaceAISettings, 'findOne', () => chain(settings));
  t.mock.method(GoogleConnection, 'findOne', () => ({ select: () => chain({ _id: connectionId, workspace, user: 'google-user', credentials: {}, reconnectRequired: false, disconnectPending: false }) }));
  t.mock.method(GoogleLocationLink, 'findOne', () => chain({ workspace, googleConnection: connectionId, status: 'linked', accountResource: 'accounts/acct', locationResource: 'accounts/acct/locations/loc' }));
  await assert.rejects(() => publishAutomaticReviewReply({
    operationId, workspaceId: workspace,
    connectionService: { withAccessToken: async (_user, fn) => ({ data: await fn('token', {}) }) },
    reviews: {
      get: async () => ({ name: 'accounts/acct/locations/loc/reviews/' + externalReviewId }),
      updateReply: async () => ({})
    },
  }), { code: 'reply_not_confirmed' });
  assert.equal(operationUpdates.at(-1).$set.status, 'UNCERTAIN');
  assert.equal(operationUpdates.at(-1).$set.errorCode, 'reply_not_confirmed');
  assert.equal(draftUpdates.length, 0);
});

test('does not write when the live Google review already has a reply', async (t) => {
  const previousFlag = process.env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED; process.env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED = 'true'; t.after(() => { if (previousFlag === undefined) delete process.env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED; else process.env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED = previousFlag; });
  const operation = { _id: operationId, workspace, googleConnection: connectionId, accountId: 'acct', locationId: 'loc', reviewId: externalReviewId, draft: draftId, policyVersion: 'v1', status: 'READY', attemptCount: 0 };
  t.mock.method(AutomaticReviewPublishingOperation, 'findOne', () => chain(operation));
  t.mock.method(AutomaticReviewPublishingOperation, 'findOneAndUpdate', () => chain({ ...operation, owner: 'automatic-worker:test', reservationToken: 'reservation' }));
  t.mock.method(AutomaticReviewPublishingOperation, 'updateOne', async () => ({ acknowledged: true }));
  t.mock.method(Business, 'findById', () => ({ select: () => chain({ _id: workspace }) }));
  t.mock.method(GoogleReview, 'findOne', () => chain({ workspace, googleConnection: connectionId, accountId: 'acct', locationId: 'loc', reviewId: externalReviewId, rating: 5, reviewText: 'Excellent.' }));
  t.mock.method(ReviewReplyDraft, 'findOne', () => chain({ _id: draftId, workspace, accountId: 'acct', locationId: 'loc', reviewId: externalReviewId, status: 'APPROVED', generatedReply: 'Thanks.' }));
  t.mock.method(ReviewReplyDraft, 'updateOne', async () => ({ acknowledged: true }));
  t.mock.method(WorkspaceAISettings, 'findOne', () => chain({ automaticRepliesEnabled: true, reviewReplyMode: 'AUTOMATIC', consentStatus: 'GRANTED', consentAcceptedBy: 'owner', consentAcceptedAt: new Date(), consentVersion: 'v1', eligibleRatings: [4, 5], excludedReviewConditions: [] }));
  t.mock.method(GoogleConnection, 'findOne', () => ({ select: () => chain({ _id: connectionId, workspace, user: 'google-user', credentials: {}, reconnectRequired: false, disconnectPending: false }) }));
  t.mock.method(GoogleLocationLink, 'findOne', () => chain({ workspace, googleConnection: connectionId, status: 'linked', accountResource: 'accounts/acct', locationResource: 'accounts/acct/locations/loc' }));
  let writes = 0;
  for (const reply of [{ comment: 'Existing reply' }, { reviewReplyState: 'PENDING' }]) {
    await assert.rejects(() => publishAutomaticReviewReply({ operationId, workspaceId: workspace, connectionService: { withAccessToken: async (_user, fn) => fn('token', {}) }, reviews: { get: async () => ({ name: `accounts/acct/locations/loc/reviews/${externalReviewId}`, reviewReply: reply }), updateReply: async () => { writes += 1; } } }), { code: 'review_already_replied' });
  }
  assert.equal(writes, 0);
});

test('marks disabled preflight operations terminal so recovery cannot requeue them forever', async (t) => {
  const previousFlag = process.env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED;
  delete process.env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED;
  t.after(() => { if (previousFlag === undefined) delete process.env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED; else process.env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED = previousFlag; });
  const operation = { _id: operationId, workspace, googleConnection: connectionId, accountId: 'acct', locationId: 'loc', reviewId: externalReviewId, draft: draftId, policyVersion: 'v1', status: 'READY', attemptCount: 0 };
  const updates = [];
  t.mock.method(AutomaticReviewPublishingOperation, 'findOne', () => chain(operation));
  t.mock.method(AutomaticReviewPublishingOperation, 'updateOne', async (filter, update) => { updates.push({ filter, update }); return { acknowledged: true }; });
  t.mock.method(ReviewReplyDraft, 'updateOne', async () => ({ acknowledged: true }));
  const result = await publishAutomaticReviewReply({ operationId, workspaceId: workspace, connectionService: null });
  assert.equal(result.status, 'DISABLED');
  assert.equal(result.reasonCode, 'publishing_disabled');
  assert.equal(updates[0].update.$set.status, 'DISABLED');
  assert.equal(updates[0].update.$set.errorCode, 'publishing_disabled');
});

test('marks retry exhaustion failed instead of leaving a READY operation for recovery', async (t) => {
  const previousFlag = process.env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED;
  process.env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED = 'true';
  t.after(() => { if (previousFlag === undefined) delete process.env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED; else process.env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED = previousFlag; });
  const operation = { _id: operationId, workspace, googleConnection: connectionId, accountId: 'acct', locationId: 'loc', reviewId: externalReviewId, draft: draftId, policyVersion: 'v1', status: 'READY', attemptCount: 3 };
  const updates = [];
  t.mock.method(AutomaticReviewPublishingOperation, 'findOne', () => chain(operation));
  t.mock.method(AutomaticReviewPublishingOperation, 'updateOne', async (filter, update) => { updates.push({ filter, update }); return { acknowledged: true }; });
  t.mock.method(ReviewReplyDraft, 'updateOne', async () => ({ acknowledged: true }));
  const result = await publishAutomaticReviewReply({ operationId, workspaceId: workspace, connectionService: null });
  assert.equal(result.status, 'FAILED');
  assert.equal(result.reasonCode, 'retry_exhausted');
  assert.equal(result.providerCallMade, false);
  assert.equal(updates[0].update.$set.status, 'FAILED');
  assert.equal(updates[0].update.$set.errorCode, 'retry_exhausted');
});

test('marks the draft terminal after the final rate-limit attempt', async (t) => {
  const previousFlag = process.env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED;
  process.env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED = 'true';
  t.after(() => { if (previousFlag === undefined) delete process.env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED; else process.env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED = previousFlag; });
  const operation = { _id: operationId, workspace, googleConnection: connectionId, accountId: 'acct', locationId: 'loc', reviewId: externalReviewId, draft: draftId, policyVersion: 'v1', status: 'READY', attemptCount: 2 };
  const settings = { automaticRepliesEnabled: true, reviewReplyMode: 'AUTOMATIC', consentStatus: 'GRANTED', consentAcceptedBy: 'owner', consentAcceptedAt: new Date(), consentVersion: 'v1', eligibleRatings: [4, 5], excludedReviewConditions: [] };
  const review = { workspace, googleConnection: connectionId, accountId: 'acct', locationId: 'loc', reviewId: externalReviewId, rating: 5, reviewText: 'Excellent.' };
  const draft = { _id: draftId, workspace, accountId: 'acct', locationId: 'loc', reviewId: externalReviewId, status: 'GENERATED', generatedReply: 'Thank you.' };
  const connection = { _id: connectionId, workspace, user: 'google-user', credentials: {}, reconnectRequired: false, disconnectPending: false };
  const rateLimit = Object.assign(new Error('rate limited'), { response: { status: 429, data: { error: { status: 'RESOURCE_EXHAUSTED', message: 'try later' } } } });
  let draftUpdate;
  t.mock.method(AutomaticReviewPublishingOperation, 'findOne', () => chain(operation));
  t.mock.method(AutomaticReviewPublishingOperation, 'findOneAndUpdate', () => chain({ ...operation, attemptCount: 3, owner: 'owner', reservationToken: 'token' }));
  t.mock.method(AutomaticReviewPublishingOperation, 'updateOne', async () => ({ acknowledged: true }));
  t.mock.method(Business, 'findById', () => ({ select: () => chain({ _id: workspace, owner: 'owner' }) }));
  t.mock.method(GoogleReview, 'findOne', () => chain(review));
  t.mock.method(ReviewReplyDraft, 'findOne', () => chain(draft));
  t.mock.method(ReviewReplyDraft, 'updateOne', async (_filter, update) => { draftUpdate = update; return { acknowledged: true }; });
  t.mock.method(WorkspaceAISettings, 'findOne', () => chain(settings));
  t.mock.method(GoogleConnection, 'findOne', () => ({ select: () => chain(connection) }));
  t.mock.method(GoogleLocationLink, 'findOne', () => chain({ workspace, googleConnection: connectionId, status: 'linked', accountResource: 'accounts/acct', locationResource: 'accounts/acct/locations/loc' }));
  let result;
  await assert.rejects(async () => { try {
    await publishAutomaticReviewReply({ operationId, workspaceId: workspace, connectionService: { withAccessToken: async () => ({ providerError: rateLimit }) }, reviews: { get: async () => ({ name: `accounts/acct/locations/loc/reviews/${externalReviewId}` }), updateReply: async () => ({}) } });
  } catch (error) { result = error; throw error; } });
  assert.equal(result.code, 'rate_limited');
  assert.deepEqual(draftUpdate.$set, { status: 'FAILED', failureCode: 'rate_limited' });
});
