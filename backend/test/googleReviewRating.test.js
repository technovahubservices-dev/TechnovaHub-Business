import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeGoogleRating } from '../controllers/googleReviewSyncController.js';

test('normalizes Google review rating enums and preserves valid numbers', () => {
  assert.deepEqual(['ONE', 'TWO', 'THREE', 'FOUR', 'FIVE'].map(normalizeGoogleRating), [1, 2, 3, 4, 5]);
  assert.equal(normalizeGoogleRating(' five '), 5);
  assert.equal(normalizeGoogleRating(1), 1);
  assert.equal(normalizeGoogleRating(4.5), 4.5);
});

test('unknown, missing and invalid ratings are omitted safely', () => {
  assert.equal(normalizeGoogleRating(undefined), undefined);
  assert.equal(normalizeGoogleRating(null), undefined);
  assert.equal(normalizeGoogleRating('SIX'), undefined);
  assert.equal(normalizeGoogleRating(0), undefined);
  assert.equal(normalizeGoogleRating(6), undefined);
});
