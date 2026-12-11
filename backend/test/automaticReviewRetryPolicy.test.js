import assert from 'node:assert/strict';
import test from 'node:test';
import { confirmedSafeToRetry } from '../services/automaticReviewPublishingService.js';

test('only an explicit rate-limit response is classified safe to retry', () => {
  assert.equal(confirmedSafeToRetry('rate_limited', 429), true);
  assert.equal(confirmedSafeToRetry('reauthorization_required', 403), false);
  assert.equal(confirmedSafeToRetry('provider_failed', 400), false);
  assert.equal(confirmedSafeToRetry('provider_unavailable', 503), false);
  assert.equal(confirmedSafeToRetry('provider_timeout', 408), false);
  assert.equal(confirmedSafeToRetry('review_already_replied', 409), false);
});
