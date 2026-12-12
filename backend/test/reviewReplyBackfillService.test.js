import assert from 'node:assert/strict';
import test from 'node:test';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import GoogleReview from '../models/GoogleReview.js';
import ReviewProcessingClaim from '../models/ReviewProcessingClaim.js';
import ReviewReplyDraft from '../models/ReviewReplyDraft.js';
import WorkspaceAISettings from '../models/WorkspaceAISettings.js';
import AutomaticReviewReplyProcessing from '../models/AutomaticReviewReplyProcessing.js';
import { processAutomaticReviewReply } from '../services/automaticReviewReplyService.js';
import { createGeminiService } from '../services/geminiService.js';
import { acquireReviewProcessingClaim } from '../services/reviewProcessingClaimService.js';
import { backfillReviewDrafts, enqueueReviewDraftBackfill, loadReviewDraftState, reviewGenerationState } from '../services/reviewReplyBackfillService.js';

const scope = {
  workspace: '507f1f77bcf86cd799439411', connectionId: '507f1f77bcf86cd799439412',
  userId: '507f1f77bcf86cd799439413', accountId: 'account', locationId: 'location',
};
const makeReview = (id, fields) => ({
  _id: id, reviewId: id, workspace: scope.workspace, googleConnection: scope.connectionId,
  accountId: scope.accountId, locationId: scope.locationId, rating: 5, reviewText: 'Good service.', ...fields,
});
const query = (get) => ({ select() { return this; }, sort() { return this; }, lean: async () => get() });
const reply = '{"content":"Thanks for sharing your rating."}';

function mockStorage(t, reviews, drafts = [], claims = [], settings = { reviewReplyMode: 'SUGGESTIONS_ONLY' }) {
  const history = [];
  t.mock.method(GoogleLocationLink, 'exists', async (filter) => {
    assert.equal(filter.workspace, scope.workspace);
    assert.equal(filter.googleConnection, scope.connectionId);
    assert.equal(filter.locationResource, 'accounts/account/locations/location');
    return { _id: 'link' };
  });
  t.mock.method(GoogleReview, 'find', (filter) => {
    assert.equal(filter.googleConnection, scope.connectionId);
    return query(() => reviews);
  });
  t.mock.method(GoogleReview, 'findOne', (filter) => query(() => reviews.find((review) => review._id === filter._id)));
  t.mock.method(ReviewReplyDraft, 'find', (filter) => { assert.equal(filter.googleConnection, scope.connectionId); return query(() => drafts); });
  t.mock.method(ReviewReplyDraft, 'findOne', (filter) => query(() => drafts.find((draft) => draft.reviewId === filter.reviewId)));
  t.mock.method(ReviewReplyDraft, 'create', async (data) => {
    const draft = { _id: `draft-${data.reviewId}`, ...data };
    drafts.push(draft);
    return draft;
  });
  t.mock.method(ReviewProcessingClaim, 'find', () => query(() => claims));
  t.mock.method(WorkspaceAISettings, 'findOne', () => query(() => settings));
  t.mock.method(AutomaticReviewReplyProcessing, 'create', async (data) => { history.push(data); return data; });
  return history;
}

test('location backfill finds older text and rating-only reviews and preserves existing replies and drafts', async (t) => {
  const reviews = [
    makeReview('old-text'), makeReview('rating-only', { reviewText: '' }), makeReview('generated'),
    makeReview('approved'), makeReview('published'), makeReview('google-replied', { reply: { state: 'PENDING' } }),
  ];
  const drafts = [
    { reviewId: 'generated', status: 'GENERATED', generatedReply: 'Original draft' },
    { reviewId: 'approved', status: 'APPROVED', editedReply: 'Approved by the business' },
    { reviewId: 'published', status: 'PUBLISHED', editedReply: 'Already on Google' },
  ];
  const preserved = structuredClone(drafts);
  mockStorage(t, reviews, drafts, [{
    reviewId: 'old-text', status: 'FAILED', lastErrorCode: 'generation_failed', completedAt: new Date(0),
  }]);
  const prompts = [];
  const delays = [];
  const options = {
    pause: async (ms) => delays.push(ms),
    processReview: (input) => {
      assert.equal(input.draftOnly, true);
      return processAutomaticReviewReply({
        ...input, ai: { generate: async (prompt) => { prompts.push(prompt); return reply; } },
        notify: async () => {},
        enqueuePreparation: async () => assert.fail('backfill must never enqueue publishing'),
      });
    },
  };

  const first = await backfillReviewDrafts(scope, options);
  assert.equal(first.status, 'COMPLETED');
  assert.equal(first.generated, 2);
  assert.equal(first.failed, 0);
  assert.equal((await backfillReviewDrafts(scope, options)).generated, 0);
  assert.deepEqual(drafts.slice(0, 3), preserved);
  assert.deepEqual(drafts.slice(3).map(({ reviewId, status }) => [reviewId, status]), [['old-text', 'GENERATED'], ['rating-only', 'GENERATED']]);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /Rating: 5/);
  assert.match(prompts[1], /rating only and no written feedback/i);
  assert.deepEqual(delays, [1000]);
  assert.equal((await loadReviewDraftState(scope)).undrafted[0].reasonCode, 'already_replied');
});

test('failed and rejected drafts are recoverable while active drafts remain duplicate guards', async (t) => {
  const reviews = [makeReview('failed'), makeReview('rejected'), makeReview('active')];
  const drafts = [
    { reviewId: 'failed', status: 'FAILED' },
    { reviewId: 'rejected', status: 'REJECTED' },
    { reviewId: 'active', status: 'GENERATED' },
  ];
  mockStorage(t, reviews, drafts);
  const seen = [];
  const result = await backfillReviewDrafts(scope, {
    processReview: async ({ reviewId }) => {
      seen.push(String(reviewId));
      return { status: 'GENERATED', reasonCode: 'generated' };
    },
    pause: async () => {},
  });
  assert.equal(result.generated, 2);
  assert.deepEqual(seen.sort(), ['failed', 'rejected']);
  assert.deepEqual(result.reasonCounts, { generated: 2 });
});

test('duplicate-draft claims with active linked drafts are guarded and not requeued', async (t) => {
  const review = makeReview('duplicate-active');
  const drafts = [{ _id: 'active-draft', reviewId: review.reviewId, status: 'PUBLISHED' }];
  const claims = [{ reviewId: review.reviewId, status: 'SKIPPED', lastErrorCode: 'duplicate_draft', draft: 'active-draft' }];
  mockStorage(t, [review], drafts, claims);
  assert.equal(reviewGenerationState(review, null, claims[0], new Date(), drafts[0]).status, 'DUPLICATE_DRAFT_GUARDED');
  let calls = 0;
  const state = await loadReviewDraftState(scope);
  assert.equal(state.undrafted.length, 0);
  const result = await backfillReviewDrafts(scope, { processReview: async () => { calls += 1; }, pause: async () => {} });
  assert.equal(result.generated, 0);
  assert.equal(calls, 0);
});

test('duplicate-draft claims with failed or rejected linked drafts remain recoverable', async (t) => {
  for (const status of ['FAILED', 'REJECTED']) {
    const review = makeReview(`duplicate-${status.toLowerCase()}`);
    const drafts = [{ _id: `draft-${status}`, reviewId: review.reviewId, status }];
    const claims = [{ reviewId: review.reviewId, status: 'SKIPPED', lastErrorCode: 'duplicate_draft', draft: `draft-${status}` }];
    mockStorage(t, [review], drafts, claims);
    const state = await loadReviewDraftState(scope);
    assert.equal(state.undrafted[0].status, 'MISSING');
    let processed = false;
    const result = await backfillReviewDrafts(scope, { processReview: async () => { processed = true; return { status: 'GENERATED', reasonCode: 'generated' }; }, pause: async () => {} });
    assert.equal(result.generated, 1);
    assert.equal(processed, true);
  }
});

test('duplicate-draft claims with missing linked drafts become explicit inconsistencies and are not requeued', async (t) => {
  const review = makeReview('duplicate-missing');
  const claims = [{ reviewId: review.reviewId, status: 'SKIPPED', lastErrorCode: 'duplicate_draft', draft: 'missing-draft' }];
  mockStorage(t, [review], [], claims);
  assert.equal(reviewGenerationState(review, null, claims[0], new Date()).status, 'INCONSISTENT');
  const state = await loadReviewDraftState(scope);
  assert.equal(state.undrafted[0].status, 'INCONSISTENT');
  assert.equal(state.undrafted[0].reasonCode, 'duplicate_draft_reference_missing');
  let calls = 0;
  const result = await backfillReviewDrafts(scope, { processReview: async () => { calls += 1; }, pause: async () => {} });
  assert.equal(result.status, 'INCONSISTENT');
  assert.equal(result.generated, 0);
  assert.equal(calls, 0);
});

test('unrelated skipped claims retain normal missing-review behavior', async (t) => {
  const review = makeReview('skipped-other');
  mockStorage(t, [review], [], [{ reviewId: review.reviewId, status: 'SKIPPED', lastErrorCode: 'some_other_reason' }]);
  const state = await loadReviewDraftState(scope);
  assert.equal(state.undrafted[0].status, 'MISSING');
});

test('duplicate-draft claims with an unknown linked draft status are held for investigation', () => {
  const review = makeReview('duplicate-unknown');
  const claim = { reviewId: review.reviewId, status: 'SKIPPED', lastErrorCode: 'duplicate_draft', draft: 'unknown-draft' };
  assert.equal(reviewGenerationState(review, null, claim, new Date(), { _id: 'unknown-draft', status: 'LEGACY' }).status, 'INCONSISTENT');
});

test('duplicate-draft claims with a draft for another review are held for investigation', () => {
  const review = makeReview('duplicate-mismatch');
  const claim = { reviewId: review.reviewId, status: 'SKIPPED', lastErrorCode: 'duplicate_draft', draft: 'other-draft' };
  assert.equal(reviewGenerationState(review, null, claim, new Date(), { _id: 'other-draft', reviewId: 'different-review', status: 'PUBLISHED' }).reasonCode, 'duplicate_draft_reference_mismatch');
});

test('backfill records per-review skip reasons and does not leave duplicate skips pending', async (t) => {
  const reviews = [makeReview('blocked')];
  mockStorage(t, reviews, []);
  const result = await backfillReviewDrafts(scope, {
    processReview: async () => ({ status: 'SKIPPED_INELIGIBLE', reasonCode: 'consent_missing' }),
    pause: async () => {},
  });
  assert.equal(result.skipped, 1);
  assert.deepEqual(result.reasonCounts, { consent_missing: 1 });
  assert.equal(result.remaining, 0);
});

test('manual generation racing a backfill shares the claim and creates one draft', async (t) => {
  const review = makeReview('race');
  const drafts = [];
  mockStorage(t, [review], drafts);
  let calls = 0;
  const processReview = (input) => processAutomaticReviewReply({
    ...input, ai: { generate: async () => { calls += 1; return reply; } }, notify: async () => {},
  });
  await Promise.all([
    backfillReviewDrafts(scope, { processReview, pause: async () => {} }),
    processReview({ reviewId: review._id, workspaceId: scope.workspace, userId: scope.userId, draftOnly: true }),
  ]);
  assert.equal(calls, 1);
  assert.equal(drafts.length, 1);
  assert.ok(drafts[0].generationKey);
  assert.ok(ReviewReplyDraft.schema.indexes().some(([fields, options]) => fields.generationKey && options.unique));
});

test('temporary claim contention defers backfill without consuming the review', async (t) => {
  const review = makeReview('deferred-review');
  mockStorage(t, [review], []);
  const retryAt = new Date(Date.now() + 1000);
  const result = await backfillReviewDrafts(scope, {
    processReview: async () => ({ status: 'DEFERRED', reasonCode: 'processing_claim_active', retryAt }),
    pause: async () => {},
  });
  assert.equal(result.status, 'WAITING');
  assert.equal(result.reasonCode, 'processing_claim_active');
  assert.equal(result.remaining, 1);
  assert.equal(result.skipped, 0);
  assert.equal(result.nextRetryAt.getTime(), retryAt.getTime());
});

test('automatic backfill keeps publishing enabled and queues preparation after generating a new draft', async (t) => {
  const review = makeReview('automatic-review');
  const drafts = [];
  mockStorage(t, [review], drafts, [], { reviewReplyMode: 'AUTOMATIC', automaticRepliesEnabled: true, consentStatus: 'GRANTED', consentAcceptedBy: scope.userId, consentAcceptedAt: new Date(), consentVersion: 'v1', eligibleRatings: [4, 5], excludedReviewConditions: [] });
  let draftOnly;
  let preparationCalls = 0;
  const result = await backfillReviewDrafts({ ...scope, automatic: true }, {
    processReview: (input) => { draftOnly = input.draftOnly; return processAutomaticReviewReply({ ...input, ai: { generate: async () => reply }, notify: async () => {}, enqueuePreparation: async (identity) => { assert.equal(identity.connectionId, scope.connectionId); preparationCalls += 1; } }); },
    pause: async () => {},
  });
  assert.equal(result.generated, 1);
  assert.equal(draftOnly, false);
  assert.equal(preparationCalls, 1);
});

test('backfill preserves an approved reply that appears during generation', async (t) => {
  const review = makeReview('approval-race');
  const drafts = [];
  const approved = { _id: 'approved-draft', reviewId: review.reviewId, status: 'APPROVED', editedReply: 'Owner approved reply.' };
  mockStorage(t, [review], drafts);
  const result = await backfillReviewDrafts(scope, {
    processReview: (input) => processAutomaticReviewReply({
      ...input, ai: { generate: async () => { drafts.push(approved); return reply; } },
    }),
  });
  assert.equal(result.generated, 0);
  assert.deepEqual(drafts, [approved]);
});

test('Gemini SDK 429 records a retryable cooldown, stops the batch and permits recovery', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const reviews = [makeReview('429'), makeReview('next')];
  const drafts = [];
  const history = mockStorage(t, reviews, drafts);
  let calls = 0;
  t.mock.method(console, 'error', () => {});
  const ai = createGeminiService({ apiKey: 'test-key', model: 'test-model' }, {
    models: { generateContent: async () => {
      if (++calls === 1) throw Object.assign(new Error('Quota exceeded'), { status: 429 });
      return { text: reply };
    } },
  });
  const options = {
    processReview: (input) => processAutomaticReviewReply({ ...input, ai, notify: async () => {} }),
    pause: async () => {},
  };

  const first = await backfillReviewDrafts(scope, options);
  assert.equal(first.status, 'WAITING');
  assert.equal(first.reasonCode, 'gemini_rate_limited');
  assert.equal(calls, 1);
  assert.equal(drafts.length, 0);
  assert.equal(history[0].reasonCode, 'gemini_rate_limited');
  const identity = { workspace: scope.workspace, googleConnection: scope.connectionId, accountId: scope.accountId, locationId: scope.locationId, reviewId: reviews[0].reviewId, operationVersion: 'v1' };
  assert.equal(await acquireReviewProcessingClaim(identity), null);
  const cooldown = { status: 'RECOVERABLE', lastErrorCode: 'gemini_rate_limited', nextRetryAt: new Date(Date.now() + 30_000) };
  assert.equal(reviewGenerationState(reviews[0], null, cooldown).status, 'COOLDOWN');
  t.mock.timers.tick(30_001);
  assert.equal(reviewGenerationState(reviews[0], null, cooldown).status, 'GENERATION_FAILED');
  assert.equal((await backfillReviewDrafts(scope, options)).generated, 2);
  assert.equal(calls, 3);
});

test('backfill queue coalesces requests per linked location and configures capped exponential retries', async () => {
  const jobs = [];
  const queue = { getJob: async () => null, add: async (...args) => { jobs.push(args); } };
  await enqueueReviewDraftBackfill(scope, queue);
  await enqueueReviewDraftBackfill({ ...scope, userId: 'another-owner' }, queue);
  await enqueueReviewDraftBackfill({ ...scope, locationId: 'another-location' }, queue);
  const [[name, , options], [, , sameLocation], [, , differentLocation]] = jobs;
  assert.equal(name, 'REVIEW_DRAFT_BACKFILL');
  assert.equal(options.jobId, sameLocation.jobId);
  assert.notEqual(options.jobId, differentLocation.jobId);
  assert.equal(options.attempts, 4);
  assert.deepEqual(options.backoff, { type: 'exponential', delay: 5000 });
  assert.ok(options.removeOnComplete.age > 0);
  assert.ok(options.removeOnFail.age > 0);
});
