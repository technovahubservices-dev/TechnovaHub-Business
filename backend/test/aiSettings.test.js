import assert from 'node:assert/strict';
import test from 'node:test';
import WorkspaceAISettings from '../models/WorkspaceAISettings.js';
import AutomaticReviewPublishingOperation from '../models/AutomaticReviewPublishingOperation.js';
import AutomaticReviewReplyProcessing from '../models/AutomaticReviewReplyProcessing.js';
import GoogleReview from '../models/GoogleReview.js';
import { createAISettingsController } from '../controllers/aiSettingsController.js';

const workspace = '507f1f77bcf86cd799439201'; const user = '507f1f77bcf86cd799439202';
const req = (role = 'business_owner', body = {}) => ({ user: { _id: user }, workspace: { _id: workspace, role }, body });
const res = () => ({ statusCode: 200, status(n) { this.statusCode = n; return this; }, json(value) { this.value = value; return this; } });
const query = (value) => ({ select() { return this; }, sort() { return this; }, limit() { return this; }, lean: async () => value });

test('AI review settings default safely and require explicit owner consent', async (t) => {
  t.mock.method(WorkspaceAISettings, 'findOneAndUpdate', () => ({ lean: async () => ({ workspace, reviewReplyMode: 'SUGGESTIONS_ONLY', automaticRepliesEnabled: false, consentStatus: 'NOT_GRANTED', eligibleRatings: [4, 5], excludedReviewConditions: ['negative'], replyTone: 'FRIENDLY', businessContext: '' }) }));
  const controller = createAISettingsController(); const output = res(); await controller.get(req(), output); assert.equal(output.value.settings.automaticRepliesEnabled, false);
  const denied = res(); await controller.update(req('business_owner', { reviewReplyMode: 'AUTOMATIC' }), denied); assert.equal(denied.statusCode, 400); assert.equal(denied.value.code, 'consent_required');
  const blocked = res(); await controller.update(req('business_owner', { reviewReplyMode: 'AUTOMATIC', consent: true }), blocked); assert.equal(blocked.statusCode, 409); assert.equal(blocked.value.code, 'publishing_disabled');
});

test('team members cannot change AI automation settings', async () => {
  const output = res(); await createAISettingsController().update(req('team_member', { reviewReplyMode: 'SUGGESTIONS_ONLY' }), output); assert.equal(output.statusCode, 403);
});

test('publishing status separates later confirmed replies from historical not-found failures', async (t) => {
  const failedAt = new Date('2026-12-11T10:08:40.000Z');
  const later = new Date('2026-12-12T05:53:00.000Z');
  const failed = [1, 2, 3, 4, 5, 6].map((index) => ({ workspace, accountId: 'account', locationId: 'location', reviewId: `review-${index}`, status: 'FAILED', updatedAt: failedAt, errorCode: index < 3 ? 'provider_failed' : 'retry_exhausted', providerStatus: index < 3 ? 404 : null, providerCode: index < 3 ? 'NOT_FOUND' : null }));
  const reviews = failed.slice(2).map((operation) => ({ ...operation, reply: { comment: 'confirmed', state: 'APPROVED', updateTime: later }, lastSyncedAt: later }));
  const processing = failed.slice(2).map((operation) => ({ ...operation, status: 'PUBLISHED', reasonCode: 'published', updatedAt: later }));
  t.mock.method(AutomaticReviewPublishingOperation, 'find', () => query(failed));
  t.mock.method(GoogleReview, 'find', () => query(reviews));
  t.mock.method(AutomaticReviewReplyProcessing, 'find', () => query(processing));
  const output = res();
  await createAISettingsController().publishingStatus(req(), output);
  assert.equal(output.value.historicalFailures, 6);
  assert.equal(output.value.failures, 6);
  assert.equal(output.value.recovered, 4);
  assert.equal(output.value.notFound, 2);
  assert.equal(output.value.actionableUnresolved, 0);
  assert.equal(output.value.actionableUnresolvedVerified, true);
  assert.ok(failed.every((operation) => operation.status === 'FAILED'));
});

test('publishing status does not guess an actionable count for an unclassified failure', async (t) => {
  const failed = [{ workspace, accountId: 'account', locationId: 'location', reviewId: 'review-unknown', status: 'FAILED', updatedAt: new Date('2026-12-11T10:08:40.000Z'), errorCode: 'provider_failed' }];
  t.mock.method(AutomaticReviewPublishingOperation, 'find', () => query(failed));
  t.mock.method(GoogleReview, 'find', () => query([]));
  t.mock.method(AutomaticReviewReplyProcessing, 'find', () => query([]));
  const output = res();
  await createAISettingsController().publishingStatus(req(), output);
  assert.equal(output.value.historicalFailures, 1);
  assert.equal(output.value.recovered, 0);
  assert.equal(output.value.notFound, 0);
  assert.equal(output.value.actionableUnresolved, null);
  assert.equal(output.value.actionableUnresolvedVerified, false);
});
