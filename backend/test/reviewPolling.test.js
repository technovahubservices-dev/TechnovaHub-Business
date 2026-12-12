import assert from 'node:assert/strict';
import test from 'node:test';
import { google } from 'googleapis';
import { configureReviewPolling, pollingEnabled, pollingIntervalMs } from '../services/reviewPollingScheduler.js';
import { reviewProcessingJobId, automaticPublishingJobId, reviewSyncJobId } from '../services/jobQueue.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import ReviewSyncHistory from '../models/ReviewSyncHistory.js';
import ReviewSyncLock from '../models/ReviewSyncLock.js';
import { buildGoogleReviewValues, discoverPollableLocations, isValidGoogleReviewsPage, normalizeGoogleReviewsResponse, parseConsistentLocationLink, reviewSyncDiagnosticsForLog, reviewSyncRecoveryDecision, reviewSyncSkipReason, synchronizeLinkedLocation } from '../services/backgroundReviewSyncService.js';
import { ReviewSyncLockError } from '../services/reviewSyncLockService.js';
import { enqueueReviewSync, getJobQueueCounts, getReviewPollingSchedulerMetadata, reviewSyncJobPayload, sanitizeJobError } from '../services/jobQueue.js';

test('review polling is disabled unless explicitly enabled and validates interval', () => {
  assert.equal(pollingEnabled({}), false);
  assert.equal(pollingEnabled({ REVIEW_POLLING_ENABLED: 'true' }), true);
  assert.equal(pollingIntervalMs({ REVIEW_POLLING_INTERVAL_MS: '1000' }), 900000);
  assert.equal(pollingIntervalMs({ REVIEW_POLLING_INTERVAL_MS: '30000' }), 30000);
  assert.equal(pollingIntervalMs({ REVIEW_POLLING_INTERVAL_MS: '120000' }), 120000);
});

test('scheduler registration does not provide an explicit custom job ID', async () => {
  let captured;
  const queue = { upsertJobScheduler: async (...args) => { captured = args; return { id: 'review-polling' }; } };
  await configureReviewPolling({ queue, env: { REVIEW_POLLING_ENABLED: 'true', REVIEW_POLLING_INTERVAL_MS: '30000' } });
  assert.equal(captured[0], 'review-polling');
  assert.equal(captured[1].every, 30000);
  assert.equal(captured[2].name, 'REVIEW_POLLING');
  assert.equal(Object.hasOwn(captured[2].opts, 'jobId'), false);
});

test('review processing jobs use deterministic credential-free IDs', () => {
  const input = { workspace: 'w', accountId: 'a', locationId: 'l', googleReviewId: 'r', googleReviewDocumentId: 'd' };
  assert.equal(reviewProcessingJobId(input), reviewProcessingJobId({ ...input }));
  assert.match(reviewProcessingJobId(input), /^review-processing-[a-f0-9]{64}$/);
  assert.doesNotMatch(reviewProcessingJobId(input), /:/);
  assert.doesNotMatch(reviewProcessingJobId(input), /token|secret|Bearer/i);
});

test('automatic publishing preparation IDs retain both review identities and the draft', () => {
  const identity = { workspace: 'w', connectionId: 'connection-1', accountId: 'a', locationId: 'l', googleReviewId: 'google-r', googleReviewDocumentId: 'mongo-r', draftId: 'draft-1' };
  assert.equal(automaticPublishingJobId(identity), automaticPublishingJobId({ ...identity }));
  assert.notEqual(automaticPublishingJobId(identity), automaticPublishingJobId({ ...identity, connectionId: 'connection-2' }));
  assert.match(automaticPublishingJobId(identity), /^automatic-review-publish-[a-f0-9]{64}$/);
  assert.doesNotMatch(automaticPublishingJobId(identity), /:/);
  assert.doesNotMatch(automaticPublishingJobId(identity), /token|secret|Bearer/i);
});

test('polling skips malformed linked-location identifiers safely', async (t) => {
  t.mock.method(GoogleLocationLink, 'find', () => ({ select: () => ({ lean: async () => [{ workspace: 'not-an-object-id', googleConnection: 'also-invalid', accountResource: 'accounts/a', locationResource: 'accounts/a/locations/l' }] }) }));
  assert.deepEqual(await discoverPollableLocations(), []);
});

test('polling rejects a link whose account resource does not match its location resource', () => {
  assert.equal(parseConsistentLocationLink({ accountResource: 'accounts/account-a', locationResource: 'accounts/account-b/locations/location-1' }), null);
  assert.deepEqual(parseConsistentLocationLink({ accountResource: 'accounts/account-a', locationResource: 'accounts/account-a/locations/location-1' }), { accountId: 'account-a', locationId: 'location-1' });
});

test('review sync enqueue rejects incomplete identities before Redis access', async () => {
  await assert.rejects(() => enqueueReviewSync({ workspace: 'w', connectionId: 'c', accountId: '', locationId: 'l' }), (error) => error.code === 'invalid_review_sync_identity');
});

test('review-sync lock contention returns an explicit skip reason', () => {
  assert.equal(reviewSyncSkipReason(new ReviewSyncLockError('sync_in_progress', 'busy')), 'sync_already_running');
  assert.equal(reviewSyncSkipReason(new Error('other failure')), undefined);
});

test('review-sync job IDs are deterministic and BullMQ-safe', () => {
  const input = { workspace: 'w', connectionId: 'c', accountId: 'a', locationId: 'l' };
  assert.equal(reviewSyncJobId(input), reviewSyncJobId({ ...input }));
  assert.doesNotMatch(reviewSyncJobId(input), /:/);
  assert.doesNotMatch(reviewSyncJobId({ ...input, accountId: 'accounts/a:location:r' }), /:/);
});

test('review-sync jobs use the worker-compatible name and payload contract', () => {
  const payload = reviewSyncJobPayload({ workspace: 'w', connectionId: 'c', accountId: 'a', locationId: 'l' });
  assert.deepEqual(payload, { workspace: 'w', connectionId: 'c', accountId: 'a', locationId: 'l' });
});

test('queue diagnostics fail closed without Redis configuration', async () => {
  const previous = process.env.REDIS_URL;
  delete process.env.REDIS_URL;
  try {
    assert.equal(await getJobQueueCounts(), null);
  } finally {
    if (previous === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = previous;
  }
});

test('failed-job diagnostics sanitize provider details', () => {
  const message = sanitizeJobError('request https://example.test/x bearer secret redis://user:pass@host:6379');
  assert.doesNotMatch(message, /secret|user:pass|example\.test/);
  assert.match(message, /\[endpoint\]|\[redacted\]/);
});

test('scheduler metadata diagnostic returns safe fields and handles missing metadata', async () => {
  const queue = { getJobScheduler: async () => ({ key: 'review-polling', name: 'REVIEW_POLLING', next: 123, every: 30000, pattern: undefined, iterationCount: 2, data: { secret: 'hidden' } }) };
  assert.deepEqual(await getReviewPollingSchedulerMetadata(queue), { id: 'review-polling', name: 'REVIEW_POLLING', next: 123, every: 30000, pattern: undefined, iterationCount: 2 });
  assert.equal(await getReviewPollingSchedulerMetadata({ getJobScheduler: async () => undefined }), null);
});

test('scheduler metadata diagnostic propagates Redis errors for the worker startup guard', async () => {
  await assert.rejects(
    () => getReviewPollingSchedulerMetadata({ getJobScheduler: async () => { throw Object.assign(new Error('redis unavailable'), { code: 'ECONNREFUSED' }); } }),
    (error) => error.code === 'ECONNREFUSED'
  );
});

test('background review mapping propagates account and location from the sync target', () => {
  const values = buildGoogleReviewValues({
    target: { workspace: 'workspace-1', accountId: 'account-1', locationId: 'location-1' },
    connectionId: 'connection-1',
    reviewId: 'review-1',
    item: { starRating: 'FIVE', comment: 'Great', reviewer: { displayName: 'Reviewer' } },
  });
  assert.equal(values.accountId, 'account-1');
  assert.equal(values.locationId, 'location-1');
  assert.equal(values.rating, 5);
  assert.equal(values.googleConnection, 'connection-1');
});

test('background review sync distinguishes an empty page from a malformed provider response', () => {
  assert.equal(isValidGoogleReviewsPage({}), false);
  assert.equal(isValidGoogleReviewsPage({ reviews: [] }), true);
  assert.equal(isValidGoogleReviewsPage({ totalSize: 0 }), true);
  assert.equal(isValidGoogleReviewsPage({ data: { reviews: [] } }), false);
  assert.equal(isValidGoogleReviewsPage({ unexpected: [] }), false);
  assert.equal(isValidGoogleReviewsPage({ reviews: null }), false);
  assert.equal(isValidGoogleReviewsPage({ reviews: 'not-an-array' }), false);
  assert.equal(isValidGoogleReviewsPage({ nextPageToken: 42 }), false);
});

test('Google review response normalization handles provider data, Axios wrappers and pagination metadata', () => {
  const review = { name: 'accounts/a/locations/l/reviews/r1', comment: 'Good' };
  const direct = normalizeGoogleReviewsResponse({ reviews: [review], nextPageToken: 'next' });
  assert.deepEqual(direct.page.reviews, [review]);
  assert.equal(direct.page.nextPageToken, 'next');
  const wrapped = normalizeGoogleReviewsResponse({ status: 200, headers: { 'content-type': 'application/json' }, data: { reviews: [review] } });
  assert.deepEqual(wrapped.page.reviews, [review]);
  assert.equal(wrapped.diagnostics.status, 200);
  assert.equal(wrapped.diagnostics.contentType, 'application/json');
  const empty = normalizeGoogleReviewsResponse({ status: 200, data: {} });
  assert.deepEqual(empty.page, {});
  assert.equal(empty.diagnostics.emptyResponse, true);
  assert.equal(isValidGoogleReviewsPage(empty.page), false);
  const explicitEmpty = normalizeGoogleReviewsResponse({ status: 200, data: { reviews: [] } });
  assert.equal(explicitEmpty.diagnostics.emptyResponse, false);
  assert.equal(reviewSyncRecoveryDecision({ totalFetched: explicitEmpty.page.reviews.length }).shouldQueue, true);
  const explicitTotal = normalizeGoogleReviewsResponse({ status: 200, data: { totalSize: 0 } });
  assert.equal(explicitTotal.diagnostics.emptyResponse, false);
  assert.equal(reviewSyncRecoveryDecision({ totalFetched: 0 }).shouldQueue, true);
  const malformed = normalizeGoogleReviewsResponse({ status: 200, data: { payload: { reviews: [] } } });
  assert.equal(isValidGoogleReviewsPage(malformed.page), false);
});

test('rejected response diagnostics preserve complete provider metadata for the sync logger', () => {
  const normalized = normalizeGoogleReviewsResponse({
    __providerMeta: {
      status: 200,
      contentType: 'application/json; charset=UTF-8',
      responseType: 'object',
      responseIsNull: false,
      responseIsArray: false,
      topLevelKeys: [],
      nestedKeys: [],
      serializedResponseByteLength: 2,
      rawBodyByteLength: 2,
      headers: { 'x-goog-request-id': 'trace-id' },
      elapsedMs: 31,
      scope: { workspace: 'w', connectionId: 'c', accountId: 'a', locationId: 'l' },
    },
  });
  assert.equal(isValidGoogleReviewsPage(normalized.page), false);
  assert.deepEqual(reviewSyncDiagnosticsForLog(normalized.diagnostics), {
    responseType: 'object',
    responseIsNull: false,
    responseIsArray: false,
    serializedResponseByteLength: 2,
    rawBodyByteLength: 2,
    responseHeaders: { 'x-goog-request-id': 'trace-id' },
    providerElapsedMs: 31,
    diagnosticScope: { workspace: 'w', connectionId: 'c', accountId: 'a', locationId: 'l' },
  });
});

test('sync rejection logger receives provider metadata for an ambiguous empty response', async (t) => {
  t.mock.method(ReviewSyncLock, 'create', async () => ({ owner: 'owner' }));
  t.mock.method(ReviewSyncLock, 'findOneAndUpdate', () => ({ lean: async () => ({ owner: 'owner' }) }));
  t.mock.method(ReviewSyncLock, 'deleteOne', async () => ({ deletedCount: 1 }));
  t.mock.method(ReviewSyncHistory, 'create', async () => ({ _id: 'history-id' }));
  t.mock.method(ReviewSyncHistory, 'updateOne', async () => ({ modifiedCount: 1 }));
  const transport = Object.getPrototypeOf(new google.auth.OAuth2().transporter);
  const provider = t.mock.method(transport, 'request', async () => ({
    status: 200,
    headers: { 'content-type': 'application/json', 'x-goog-request-id': 'trace-ambiguous' },
    data: {},
  }));
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args));
  const result = await synchronizeLinkedLocation({
    target: { workspace: 'w', connectionId: 'c', userId: 'u', accountId: 'a', locationId: 'l' },
    connection: { withAccessToken: async (_userId, operation) => ({ data: await operation('token') }) },
  });
  assert.equal(provider.mock.callCount(), 1);
  assert.equal(result.code, 'google_empty_response_unconfirmed');
  const diagnostic = warnings.find(([message]) => message === 'Review sync provider response shape rejected')?.[1];
  assert.equal(diagnostic.responseType, 'object');
  assert.equal(diagnostic.responseIsNull, false);
  assert.equal(diagnostic.responseIsArray, false);
  assert.equal(diagnostic.serializedResponseByteLength, 2);
  assert.equal(diagnostic.rawBodyByteLength, null);
  assert.equal(diagnostic.responseHeaders['x-goog-request-id'], 'trace-ambiguous');
  assert.equal(diagnostic.providerApiVersion, 'v4');
  assert.equal(diagnostic.providerEndpoint, 'https://mybusiness.googleapis.com/v4/accounts/a/locations/l/reviews');
  assert.deepEqual(diagnostic.providerRequest, { pageSize: 50, orderBy: 'updateTime desc', hasPageToken: false });
  assert.ok(Number.isFinite(diagnostic.providerElapsedMs) && diagnostic.providerElapsedMs >= 0);
  assert.deepEqual(diagnostic.diagnosticScope, { workspace: 'w', connectionId: 'c', accountId: 'a', locationId: 'l' });
});

test('review recovery distinguishes ambiguous empty pages from explicit empty and valid pages', () => {
  assert.deepEqual(reviewSyncRecoveryDecision({ emptyResponsePage: true }), {
    shouldQueue: false,
    diagnosticCode: 'google_empty_response_unconfirmed',
  });
  assert.deepEqual(reviewSyncRecoveryDecision({ totalFetched: 0 }), {
    shouldQueue: true,
    diagnosticCode: 'google_zero_reviews',
  });
  assert.deepEqual(reviewSyncRecoveryDecision({ totalFetched: 0, skippedReviewCount: 2 }), {
    shouldQueue: true,
    diagnosticCode: 'google_reviews_location_mismatch',
  });
  assert.deepEqual(reviewSyncRecoveryDecision({ totalFetched: 4 }), { shouldQueue: true });
  assert.deepEqual(reviewSyncRecoveryDecision({ emptyResponsePage: true, totalFetched: 4 }), {
    shouldQueue: false,
    diagnosticCode: 'google_empty_response_unconfirmed',
  });
});

test('review sync enqueue deduplicates active jobs and recreates terminal jobs', async () => {
  const { enqueueReviewSync } = await import('../services/jobQueue.js');
  let stored = null;
  const queue = {
    async getJob() { return stored; },
    async add(name, data, opts) { stored = { id: opts.jobId, name, data, opts, async getState() { return 'active'; } }; return stored; },
  };
  const identity = { workspace: 'w', connectionId: 'c', accountId: 'a', locationId: 'l' };
  const first = await enqueueReviewSync(identity, { queue });
  assert.equal(first.wasCreated, true);
  const duplicate = await enqueueReviewSync(identity, { queue });
  assert.equal(duplicate.wasCreated, false);
  assert.equal(duplicate.deduplicated, true);
  stored.getState = async () => 'completed';
  stored.remove = async () => { stored = null; };
  const next = await enqueueReviewSync(identity, { queue });
  assert.equal(next.wasCreated, true);
  assert.equal(next.opts.attempts, 3);
  assert.deepEqual(next.opts.backoff, { type: 'exponential', delay: 60_000 });
  assert.equal(next.opts.removeOnComplete, true);
  assert.equal(next.opts.removeOnFail, true);
  assert.equal(typeof next.getState, 'function');
});

test('concurrent review sync enqueues classify only one caller as newly created', async () => {
  const { enqueueReviewSync } = await import('../services/jobQueue.js');
  let stored = null;
  const queue = {
    async getJob() { return stored; },
    async add(name, data, opts) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (!stored) stored = { id: opts.jobId, name, data, opts, async getState() { return 'active'; } };
      return stored;
    },
  };
  const identity = { workspace: 'cw', connectionId: 'cc', accountId: 'ca', locationId: 'cl' };
  const [first, second] = await Promise.all([
    enqueueReviewSync(identity, { queue }),
    enqueueReviewSync(identity, { queue }),
  ]);
  assert.equal([first.wasCreated, second.wasCreated].filter(Boolean).length, 1);
  assert.equal([first.deduplicated, second.deduplicated].filter(Boolean).length, 1);
});

test('failed review-sync jobs are removed before a fresh retry job is created', async () => {
  const { enqueueReviewSync } = await import('../services/jobQueue.js');
  let stored;
  let removeCalled = false;
  stored = { async getState() { return 'failed'; }, async remove() { removeCalled = true; stored = null; } };
  const queue = {
    async getJob() { return stored; },
    async add(name, data, opts) { stored = { id: opts.jobId, name, data, opts, async getState() { return 'active'; } }; return stored; },
  };
  const fresh = await enqueueReviewSync({ workspace: 'fw', connectionId: 'fc', accountId: 'fa', locationId: 'fl' }, { queue });
  assert.equal(removeCalled, true);
  assert.equal(fresh.wasCreated, true);
  assert.equal(fresh.opts.attempts, 3);
  assert.deepEqual(fresh.opts.backoff, { type: 'exponential', delay: 60_000 });
});

