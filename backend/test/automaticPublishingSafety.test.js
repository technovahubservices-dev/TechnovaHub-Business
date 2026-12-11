import assert from 'node:assert/strict';
import test from 'node:test';
import { automaticPublishingEnabled, evaluateAutomaticPublishingEligibility, operationKey, reserveAutomaticPublishingOperation } from '../services/automaticReviewReplyEligibilityService.js';
import AutomaticReviewPublishingOperation from '../models/AutomaticReviewPublishingOperation.js';
import { singleReviewTestAllows } from '../services/automaticPublishingConfig.js';

const workspace = '507f1f77bcf86cd799439501';
const base = {
  workspaceId: workspace,
  workspace: { _id: workspace },
  connection: { _id: '507f1f77bcf86cd799439502', workspace, credentials: { present: true } },
  link: { workspace, googleConnection: '507f1f77bcf86cd799439502', status: 'linked', accountResource: 'accounts/a', locationResource: 'accounts/a/locations/l' },
  review: { workspace, accountId: 'a', locationId: 'l', reviewId: 'r', rating: 5, reviewText: 'Great service.' },
  draft: { workspace, status: 'APPROVED' },
  settings: { automaticRepliesEnabled: true, reviewReplyMode: 'AUTOMATIC', consentStatus: 'GRANTED', consentAcceptedBy: 'owner', consentAcceptedAt: new Date(), consentVersion: 'v1', eligibleRatings: [4, 5], excludedReviewConditions: ['negative'] },
};

test('automatic publishing gate is fail-closed and validates policy', () => {
  assert.equal(automaticPublishingEnabled({}), false);
  assert.equal(automaticPublishingEnabled({ AUTOMATIC_REVIEW_PUBLISHING_ENABLED: 'false' }), false);
  assert.equal(automaticPublishingEnabled({ AUTOMATIC_REVIEW_PUBLISHING_ENABLED: 'true' }), true);
  assert.equal(evaluateAutomaticPublishingEligibility(base).eligible, true);
  assert.equal(evaluateAutomaticPublishingEligibility({ ...base, settings: { ...base.settings, consentStatus: 'REVOKED' } }).eligible, false);
  assert.equal(evaluateAutomaticPublishingEligibility({ ...base, draft: { ...base.draft, status: 'GENERATED' } }).reasonCode, 'DRAFT_NOT_APPROVED');
  assert.equal(evaluateAutomaticPublishingEligibility({ ...base, review: { ...base.review, rating: 3 } }).reasonCode, 'POLICY_REQUIRES_APPROVAL');
  assert.equal(evaluateAutomaticPublishingEligibility({ ...base, link: { ...base.link, googleConnection: 'other' } }).reasonCode, 'LOCATION_LINK_INVALID');
});

test('operation identities are deterministic and credential-free', () => {
  const identity = { workspace, accountId: 'a', locationId: 'l', reviewId: 'r', draft: 'd', policyVersion: 'v1' };
  assert.equal(operationKey(identity), operationKey({ ...identity }));
  assert.doesNotMatch(operationKey(identity), /token|secret|Bearer/i);
});

test('preparation reservation does not consume a publication attempt, while publication reservation does', async (t) => {
  const updates = [];
  const filters = [];
  t.mock.method(AutomaticReviewPublishingOperation, 'findOneAndUpdate', (filter, update) => { filters.push(filter); updates.push(update); return { lean: async () => ({ attemptCount: update.$inc?.attemptCount ?? 0 }) }; });
  const identity = { workspace, googleConnection: 'connection', accountId: 'a', locationId: 'l', reviewId: 'r', draft: 'd', policyVersion: 'v1' };
  await reserveAutomaticPublishingOperation(identity, { incrementAttempt: false });
  await reserveAutomaticPublishingOperation(identity, { incrementAttempt: true });
  assert.equal(updates[0].$inc, undefined);
  assert.deepEqual(updates[1].$inc, { attemptCount: 1 });
  assert.deepEqual(filters[0].$or[0].status.$in, ['ELIGIBILITY_CHECK', 'READY']);
  assert.deepEqual(filters[1].$or[0].status.$in, ['ELIGIBILITY_CHECK', 'READY', 'BLOCKED', 'DISABLED', 'FAILED']);
});

test('single-review publishing fence fails closed and expires', () => {
  const env = { AUTOMATIC_REVIEW_PUBLISH_SINGLE_REVIEW_ID: 'review-1', AUTOMATIC_REVIEW_PUBLISH_SINGLE_WORKSPACE_ID: workspace, AUTOMATIC_REVIEW_PUBLISH_SINGLE_REVIEW_EXPIRES_AT: '2030-01-01T00:00:00.000Z' };
  const now = Date.parse('2029-01-01T00:00:00.000Z');
  assert.equal(singleReviewTestAllows('review-1', env, now), true);
  assert.equal(singleReviewTestAllows('review-2', env, now), false);
  assert.equal(singleReviewTestAllows('review-1', env, Date.parse('2031-01-01T00:00:00.000Z')), false);
  assert.equal(singleReviewTestAllows('review-1', { AUTOMATIC_REVIEW_PUBLISH_SINGLE_REVIEW_ID: 'review-1' }, now), false);
  assert.equal(singleReviewTestAllows('review-1', {}, now), true);
});
