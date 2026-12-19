import assert from 'node:assert/strict';
import test from 'node:test';
import GoogleReview from '../models/GoogleReview.js';
import WorkspaceAISettings from '../models/WorkspaceAISettings.js';
import ReviewReplyDraft from '../models/ReviewReplyDraft.js';
import AutomaticReviewReplyProcessing from '../models/AutomaticReviewReplyProcessing.js';
import { buildReviewReplyPrompt, processAutomaticReviewReply } from '../services/automaticReviewReplyService.js';

const workspace = '507f1f77bcf86cd799439301';
const reviewObjectId = '507f1f77bcf86cd799439302';
const review = { _id: reviewObjectId, workspace, googleConnection: '507f1f77bcf86cd799439303', accountId: 'acct', locationId: 'loc', reviewId: 'review-1', rating: 5, reviewText: 'Great service and friendly staff.', reviewerName: 'Customer' };
const chain = (value) => ({ sort: () => ({ lean: async () => value }), lean: async () => value });
const settings = (overrides = {}) => ({ workspace, reviewReplyMode: 'AUTOMATIC', automaticRepliesEnabled: true, consentStatus: 'GRANTED', consentAcceptedBy: 'owner', consentAcceptedAt: new Date(), consentVersion: 'v1', eligibleRatings: [4, 5], excludedReviewConditions: ['negative', 'sensitive'], replyTone: 'FRIENDLY', ...overrides });

test('review reply instructions produce natural rating-only and feedback-aware styles', () => {
  const ratingOnly = buildReviewReplyPrompt({ review: { ...review, reviewText: '' }, settings: settings() });
  assert.match(ratingOnly, /rating only and no written feedback/i);
  assert.match(ratingOnly, /without mentioning stars, the rating value/i);
  assert.match(ratingOnly, /Thank you for choosing the business/);
  assert.doesNotMatch(ratingOnly, /on behalf of GMBOT|choosing GMBOT/i);
  assert.doesNotMatch(ratingOnly, /5-star rating|five-star rating/i);

  const positive = buildReviewReplyPrompt({ review: { ...review, reviewText: 'The team resolved my account issue quickly.' }, settings: settings() });
  assert.match(positive, /Read the feedback and address its specific points/);
  assert.match(positive, /The team resolved my account issue quickly/);
  assert.match(positive, /Never invent customer experiences/);

  const neutral = buildReviewReplyPrompt({ review: { ...review, reviewText: 'The setup was fine.' }, settings: settings() });
  assert.match(neutral, /The setup was fine/);
  assert.match(neutral, /professional and friendly/);

  const criticism = buildReviewReplyPrompt({ review: { ...review, reviewText: 'I waited longer than expected for a response.' }, settings: settings() });
  assert.match(criticism, /Acknowledge constructive criticism politely and without defensiveness/);
  assert.match(criticism, /I waited longer than expected/);
  for (const text of ['', 'Good service.', 'The team explained everything clearly and helped us quickly.', 'The wait was longer than expected and communication could improve.']) {
    assert.doesNotMatch(buildReviewReplyPrompt({ review: { ...review, reviewText: text }, settings: settings() }), /Thank you for the 5-star rating/i);
  }
});

test('review eligibility accepts text-only, rating-only, and combined reviews but rejects empty invalid records and existing replies', async () => {
  const { evaluateReviewEligibility, suggestionBlockReason } = await import('../services/reviewReplyEligibilityService.js');
  const eligibleSettings = settings({ automaticRepliesEnabled: false });
  const make = (overrides = {}) => ({ reviewId: 'review-eligibility', rating: 5, reviewText: 'Helpful feedback', reply: null, ...overrides });
  for (const review of [
    make({ rating: undefined }),
    make({ reviewText: '' }),
    make(),
  ]) {
    assert.equal(suggestionBlockReason(review, eligibleSettings), null);
  }
  const ratingOnly = evaluateReviewEligibility({ workspaceId: workspace, review: make({ reviewText: '' }), settings: eligibleSettings });
  assert.equal(ratingOnly.draftEligible, true);
  assert.equal(ratingOnly.reasonCode, 'automation_disabled');
  const textOnly = evaluateReviewEligibility({ workspaceId: workspace, review: make({ rating: undefined }), settings: eligibleSettings });
  assert.equal(textOnly.draftEligible, true);
  assert.equal(textOnly.reasonCode, 'rating_unavailable');
  assert.equal(evaluateReviewEligibility({ workspaceId: workspace, review: make({ rating: 9, reviewText: 'Feedback' }), settings: eligibleSettings }).draftEligible, true);
  assert.equal(suggestionBlockReason(make({ rating: 9, reviewText: '' }), eligibleSettings), 'invalid_review');
  assert.equal(suggestionBlockReason(make({ reply: { comment: 'Business response' } }), eligibleSettings), 'already_replied');
});

test('future rating-only suggestions use a neutral support reply without modifying existing drafts', async (t) => {
  const ratingOnly = { ...review, reviewText: '' };
  const existingDraft = { _id: 'existing-generated', status: 'GENERATED', generatedReply: 'Existing approved wording.' };
  let generatedPrompt;
  let writes = 0;
  t.mock.method(ReviewReplyDraft, 'create', async (value) => { writes += 1; return { ...value, _id: 'new-draft' }; });
  t.mock.method(AutomaticReviewReplyProcessing, 'create', async (value) => value);
  t.mock.method(ReviewReplyDraft, 'findOneAndUpdate', async () => assert.fail('must not update existing drafts'));
  commonMocks(t, ratingOnly, settings({ reviewReplyMode: 'SUGGESTIONS_ONLY', automaticRepliesEnabled: false }));
  const result = await processAutomaticReviewReply({
    reviewId: reviewObjectId, workspaceId: workspace, userId: 'owner', draftOnly: true,
    ai: { model: 'gemini-test', generate: async (prompt) => {
      generatedPrompt = prompt;
      return JSON.stringify({ content: 'Thank you for choosing our business. We truly appreciate your support.' });
    } },
    notify: async () => null,
  });
  assert.equal(result.status, 'GENERATED');
  assert.match(generatedPrompt, /without mentioning stars, the rating value/i);
  assert.equal(writes, 1);

  commonMocks(t, ratingOnly, settings(), existingDraft);
  const unchanged = await processAutomaticReviewReply({
    reviewId: reviewObjectId, workspaceId: workspace, userId: 'owner',
    ai: { generate: async () => assert.fail('existing drafts must not be regenerated') },
  });
  assert.equal(unchanged.status, 'SKIPPED_INELIGIBLE');
  assert.equal(existingDraft.generatedReply, 'Existing approved wording.');
});

function commonMocks(t, reviewValue = review, settingsValue = settings(), draftValue = null) {
  t.mock.method(GoogleReview, 'findOne', () => chain(reviewValue));
  t.mock.method(WorkspaceAISettings, 'findOne', () => chain(settingsValue));
  t.mock.method(ReviewReplyDraft, 'findOne', () => chain(draftValue));
}

test('processing generates suggestions-only drafts and skips non-draft-eligible cases', async (t) => {
  t.mock.method(AutomaticReviewReplyProcessing, 'create', async (value) => value);
  t.mock.method(ReviewReplyDraft, 'create', async (value) => ({ ...value, _id: 'draft-suggestions' }));
  commonMocks(t, review, settings({ automaticRepliesEnabled: false }));
  let result = await processAutomaticReviewReply({ reviewId: reviewObjectId, workspaceId: workspace, userId: 'owner', ai: { generate: async () => JSON.stringify({ content: 'Thanks for visiting.' }) }, notify: async () => null });
  assert.equal(result.status, 'GENERATED');
  commonMocks(t, review, settings({ reviewReplyMode: 'SUGGESTIONS_ONLY' }));
  result = await processAutomaticReviewReply({ reviewId: reviewObjectId, workspaceId: workspace, userId: 'owner', ai: { generate: async () => JSON.stringify({ content: 'Thanks for visiting.' }) }, notify: async () => null });
  assert.equal(result.status, 'GENERATED');
  commonMocks(t, review, settings({ consentStatus: 'NOT_GRANTED' }));
  result = await processAutomaticReviewReply({ reviewId: reviewObjectId, workspaceId: workspace, userId: 'owner', ai: { generate: async () => { throw new Error('must not call'); } } });
  assert.equal(result.reasonCode, 'consent_missing');
  commonMocks(t, review, settings({ eligibleRatings: [4] }));
  result = await processAutomaticReviewReply({ reviewId: reviewObjectId, workspaceId: workspace, userId: 'owner', ai: { generate: async () => { throw new Error('must not call'); } } });
  assert.equal(result.reasonCode, 'rating_not_eligible');
  assert.equal(result.draftEligible, true);
});

test('eligible processing creates a draft, records history and never publishes', async (t) => {
  let createdDraft; const history = [];
  t.mock.method(ReviewReplyDraft, 'create', async (value) => { createdDraft = { ...value, _id: 'draft-1' }; return createdDraft; });
  t.mock.method(AutomaticReviewReplyProcessing, 'create', async (value) => { history.push(value); return value; });
  const notifications = [];
  let prompt;
  commonMocks(t, review, settings({ businessContext: 'Family-owned bakery; do not invent product claims.' }));
  const result = await processAutomaticReviewReply({ reviewId: reviewObjectId, workspaceId: workspace, userId: 'owner', notify: async () => null, ai: { generate: async (value) => { prompt = value; return JSON.stringify({ content: 'Thank you for your kind review.' }); } } });
  assert.equal(result.status, 'GENERATED'); assert.equal(createdDraft.status, 'GENERATED'); assert.equal(createdDraft.workspace, workspace); assert.equal(history[0].status, 'GENERATED'); assert.equal(history[0].workspace, workspace); assert.equal(history[0].reviewId, review.reviewId); assert.equal(notifications.length, 0);
  assert.equal(typeof result.draftId, 'string');
  assert.match(prompt, /Tone: FRIENDLY/);
  assert.match(prompt, /Family-owned bakery/);
});

test('draft-only processing never enqueues publishing preparation', async (t) => {
  let createdDraft; const history = []; let enqueueCalls = 0;
  t.mock.method(ReviewReplyDraft, 'create', async (value) => { createdDraft = { ...value, _id: 'draft-draft-only' }; return createdDraft; });
  t.mock.method(AutomaticReviewReplyProcessing, 'create', async (value) => { history.push(value); return value; });
  commonMocks(t);
  const result = await processAutomaticReviewReply({
    reviewId: reviewObjectId, workspaceId: workspace, userId: 'owner', draftOnly: true,
    enqueuePreparation: async () => { enqueueCalls += 1; throw new Error('must not enqueue'); },
    notify: async () => null,
    ai: { generate: async () => JSON.stringify({ content: 'Thank you for visiting.' }) },
  });
  assert.equal(result.status, 'GENERATED');
  assert.equal(createdDraft.status, 'GENERATED');
  assert.equal(history.at(-1).status, 'GENERATED');
  assert.equal(enqueueCalls, 0);
});

test('normal eligible processing retains publishing-preparation behavior', async (t) => {
  let enqueueCalls = 0;
  t.mock.method(ReviewReplyDraft, 'create', async (value) => ({ ...value, _id: 'draft-normal' }));
  t.mock.method(AutomaticReviewReplyProcessing, 'create', async (value) => value);
  commonMocks(t);
  const result = await processAutomaticReviewReply({
    reviewId: reviewObjectId, workspaceId: workspace, userId: 'owner',
    enqueuePreparation: async () => { enqueueCalls += 1; return { id: 'prepare-job' }; },
    notify: async () => null,
    ai: { generate: async () => JSON.stringify({ content: 'Thank you for visiting.' }) },
  });
  assert.equal(result.status, 'GENERATED');
  assert.equal(enqueueCalls, 1);
});

test('policy decisions distinguish approval-required ratings and sensitive reviews', async (t) => {
  const { evaluateReviewEligibility } = await import('../services/reviewReplyEligibilityService.js');
  const automatic = settings({ eligibleRatings: [4, 5], excludedReviewConditions: ['negative'] });
  const forRating = (rating, reviewText = 'The visit was fine.') => ({ ...review, rating, reviewText });
  assert.equal(evaluateReviewEligibility({ workspaceId: workspace, review: forRating(5), settings: automatic }).automaticEligible, true);
  assert.equal(evaluateReviewEligibility({ workspaceId: workspace, review: forRating(4), settings: automatic }).automaticEligible, true);
  for (const rating of [1, 2, 3]) {
    const decision = evaluateReviewEligibility({ workspaceId: workspace, review: forRating(rating), settings: automatic });
    assert.equal(decision.draftEligible, true);
    assert.equal(decision.automaticEligible, false);
    assert.equal(decision.approvalRequired, true);
  }
  const sensitiveDecision = evaluateReviewEligibility({ workspaceId: workspace, review: forRating(5, 'This is a lawsuit and requires a lawyer.'), settings: automatic });
  assert.equal(sensitiveDecision.reasonCode, 'human_review_required');
  assert.equal(sensitiveDecision.approvalRequired, true);
  assert.equal(evaluateReviewEligibility({ workspaceId: workspace, review: forRating(5), settings: settings({ consentStatus: 'REVOKED' }) }).reasonCode, 'consent_missing');
});

test('generation failure, existing drafts, duplicate and concurrent processing are safe', async (t) => {
  commonMocks(t); let historyCount = 0; let draftCount = 0;
  t.mock.method(AutomaticReviewReplyProcessing, 'create', async (value) => { historyCount += 1; return value; });
  t.mock.method(ReviewReplyDraft, 'create', async (value) => { draftCount += 1; return { ...value, _id: 'draft-failed' }; });
  let result = await processAutomaticReviewReply({ reviewId: reviewObjectId, workspaceId: workspace, userId: 'owner', ai: { generate: async () => { throw new Error('quota'); } } });
  assert.equal(result.status, 'GENERATION_FAILED'); assert.equal(draftCount, 0); assert.equal(historyCount, 1);
  commonMocks(t, review, settings(), { _id: 'manual', status: 'APPROVED', editedReply: 'Owner written reply' });
  result = await processAutomaticReviewReply({ reviewId: reviewObjectId, workspaceId: workspace, userId: 'owner', ai: { generate: async () => { throw new Error('must not call'); } } });
  assert.equal(result.status, 'SKIPPED_INELIGIBLE');
  commonMocks(t); let calls = 0;
  const mongoose = (await import('mongoose')).default;
  const previousReadyState = mongoose.connection.readyState;
  mongoose.connection.readyState = 0;
  t.after(() => { mongoose.connection.readyState = previousReadyState; });
  t.mock.method(ReviewReplyDraft, 'create', async (value) => { calls += 1; await new Promise((resolve) => setTimeout(resolve, 20)); return { ...value, _id: `draft-${calls}` }; }); t.mock.method(AutomaticReviewReplyProcessing, 'create', async (value) => value);
  const ai = { generate: async () => { await new Promise((resolve) => setTimeout(resolve, 20)); return JSON.stringify({ content: 'Thanks for visiting.' }); } };
  const results = await Promise.all([processAutomaticReviewReply({ reviewId: reviewObjectId, workspaceId: workspace, userId: 'owner', ai, notify: async () => null }), processAutomaticReviewReply({ reviewId: reviewObjectId, workspaceId: workspace, userId: 'owner', ai, notify: async () => null })]);
  assert.equal(calls, 1); assert.equal(results.filter((item) => item.status === 'GENERATED').length, 1); assert.equal(results.filter((item) => ['DEFERRED', 'SKIPPED_DUPLICATE'].includes(item.status)).length, 1);
});

test('active claim contention is deferred and existing active drafts are genuine duplicates', async (t) => {
  const mongoose = (await import('mongoose')).default;
  const previousReadyState = mongoose.connection.readyState;
  mongoose.connection.readyState = 0;
  t.after(() => { mongoose.connection.readyState = previousReadyState; });
  commonMocks(t);
  const { acquireReviewProcessingClaim } = await import('../services/reviewProcessingClaimService.js');
  const held = await acquireReviewProcessingClaim({ workspace, googleConnection: review.googleConnection, accountId: review.accountId, locationId: review.locationId, reviewId: review.reviewId, operationVersion: 'v1' }, { owner: 'another-worker', ttlMs: 60_000 });
  let generated = 0;
  const deferred = await processAutomaticReviewReply({ reviewId: reviewObjectId, workspaceId: workspace, userId: 'owner', ai: { generate: async () => { generated += 1; return 'Thanks.'; } } });
  assert.equal(deferred.status, 'DEFERRED');
  assert.equal(deferred.reasonCode, 'processing_claim_active');
  assert.equal(generated, 0);
  const { finishReviewProcessingClaim } = await import('../services/reviewProcessingClaimService.js');
  await finishReviewProcessingClaim(held, 'FAILED');

  commonMocks(t, review, settings(), { _id: 'existing-draft', status: 'GENERATED' });
  const duplicate = await processAutomaticReviewReply({ reviewId: reviewObjectId, workspaceId: workspace, userId: 'owner', ai: { generate: async () => { generated += 1; return 'Must not generate'; } } });
  assert.equal(duplicate.status, 'SKIPPED_INELIGIBLE');
  assert.equal(duplicate.reasonCode, 'already_processed');
  assert.equal(generated, 0);
});

test('a future retry window is deferred instead of being reported as a duplicate', async (t) => {
  const mongoose = (await import('mongoose')).default;
  const previousReadyState = mongoose.connection.readyState;
  mongoose.connection.readyState = 0;
  t.after(() => { mongoose.connection.readyState = previousReadyState; });
  const retryReview = { ...review, _id: 'future-retry-document', reviewId: 'future-retry-review' };
  commonMocks(t, retryReview, settings());
  const { acquireReviewProcessingClaim, finishReviewProcessingClaim } = await import('../services/reviewProcessingClaimService.js');
  const identity = {
    workspace, googleConnection: retryReview.googleConnection, accountId: retryReview.accountId,
    locationId: retryReview.locationId, reviewId: retryReview.reviewId, operationVersion: 'v1',
  };
  const claim = await acquireReviewProcessingClaim(identity, { owner: 'worker-a' });
  await finishReviewProcessingClaim(claim, 'RECOVERABLE', { nextRetryAt: new Date(Date.now() + 60_000), lastErrorCode: 'gemini_rate_limited' });
  let generated = 0;
  const result = await processAutomaticReviewReply({
    reviewId: retryReview._id,
    workspaceId: workspace,
    userId: 'worker-b',
    ai: { generate: async () => { generated += 1; return 'must not generate during retry window'; } },
  });
  assert.equal(result.status, 'DEFERRED');
  assert.equal(result.reasonCode, 'processing_claim_active');
  assert.equal(generated, 0);
  assert.ok(result.retryAt instanceof Date);
});
