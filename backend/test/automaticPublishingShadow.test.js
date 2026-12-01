import assert from 'node:assert/strict';
import test from 'node:test';
import { shadowModeEnabled, runAutomaticReviewPublishingShadow } from '../services/automaticReviewPublishingShadowService.js';

test('shadow mode is disabled by default and cannot publish when disabled', async () => {
  assert.equal(shadowModeEnabled({}), false);
  const result = await runAutomaticReviewPublishingShadow({ operationId: 'operation-id', workspaceId: '507f1f77bcf86cd799439601' });
  assert.equal(result.outcome, 'SHADOW_DISABLED');
});

test('shadow mode configuration is server-side and only accepts explicit true', () => {
  assert.equal(shadowModeEnabled({ AUTOMATIC_REVIEW_PUBLISHING_SHADOW_MODE: 'false' }), false);
  assert.equal(shadowModeEnabled({ AUTOMATIC_REVIEW_PUBLISHING_SHADOW_MODE: '1' }), false);
  assert.equal(shadowModeEnabled({ AUTOMATIC_REVIEW_PUBLISHING_SHADOW_MODE: 'true' }), true);
});
