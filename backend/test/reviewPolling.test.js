import assert from 'node:assert/strict';
import test from 'node:test';
import { pollingEnabled, pollingIntervalMs } from '../services/reviewPollingScheduler.js';
import { reviewProcessingJobId, automaticPublishingJobId, reviewSyncJobId } from '../services/jobQueue.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import { discoverPollableLocations } from '../services/backgroundReviewSyncService.js';
import { enqueueReviewSync, getJobQueueCounts, reviewSyncJobPayload, sanitizeJobError } from '../services/jobQueue.js';

test('review polling is disabled unless explicitly enabled and validates interval', () => {
  assert.equal(pollingEnabled({}), false);
  assert.equal(pollingEnabled({ REVIEW_POLLING_ENABLED: 'true' }), true);
  assert.equal(pollingIntervalMs({ REVIEW_POLLING_INTERVAL_MS: '1000' }), 900000);
  assert.equal(pollingIntervalMs({ REVIEW_POLLING_INTERVAL_MS: '30000' }), 30000);
  assert.equal(pollingIntervalMs({ REVIEW_POLLING_INTERVAL_MS: '120000' }), 120000);
});

test('review processing jobs use deterministic credential-free IDs', () => {
  const input = { workspace: 'w', accountId: 'a', locationId: 'l', googleReviewId: 'r', googleReviewDocumentId: 'd' };
  assert.equal(reviewProcessingJobId(input), reviewProcessingJobId({ ...input }));
  assert.match(reviewProcessingJobId(input), /^review-processing-w-a-l-r-d-v1$/);
  assert.doesNotMatch(reviewProcessingJobId(input), /:/);
  assert.doesNotMatch(reviewProcessingJobId(input), /token|secret|Bearer/i);
});

test('automatic publishing preparation IDs retain both review identities and the draft', () => {
  const identity = { workspace: 'w', accountId: 'a', locationId: 'l', googleReviewId: 'google-r', googleReviewDocumentId: 'mongo-r', draftId: 'draft-1' };
  assert.equal(automaticPublishingJobId(identity), automaticPublishingJobId({ ...identity }));
  assert.match(automaticPublishingJobId(identity), /^automatic-review-publish-w-a-l-google-r-mongo-r-draft-1-v1$/);
  assert.doesNotMatch(automaticPublishingJobId(identity), /:/);
  assert.doesNotMatch(automaticPublishingJobId(identity), /token|secret|Bearer/i);
});

test('polling skips malformed linked-location identifiers safely', async (t) => {
  t.mock.method(GoogleLocationLink, 'find', () => ({ select: () => ({ lean: async () => [{ workspace: 'not-an-object-id', googleConnection: 'also-invalid', accountResource: 'accounts/a', locationResource: 'accounts/a/locations/l' }] }) }));
  assert.deepEqual(await discoverPollableLocations(), []);
});

test('review sync enqueue rejects incomplete identities before Redis access', async () => {
  await assert.rejects(() => enqueueReviewSync({ workspace: 'w', connectionId: 'c', accountId: '', locationId: 'l' }), (error) => error.code === 'invalid_review_sync_identity');
});

test('review-sync job IDs are deterministic and BullMQ-safe', () => {
  const input = { workspace: 'w', connectionId: 'c', accountId: 'a', locationId: 'l' };
  assert.equal(reviewSyncJobId(input), reviewSyncJobId({ ...input }));
  assert.doesNotMatch(reviewSyncJobId(input), /:/);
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

