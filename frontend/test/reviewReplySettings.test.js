import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewReplyModeState } from '../src/services/reviewReplySettings.js';

test('automatic settings show automatic publishing', () => {
  const state = reviewReplyModeState({ reviewReplyMode: 'AUTOMATIC', automaticRepliesEnabled: true, consentStatus: 'GRANTED', consentVersion: 'v1', consentAcceptedAt: new Date() });
  assert.equal(state.mode, 'AUTOMATIC');
  assert.equal(state.badge, 'Automatic publishing');
});
test('suggestions-only settings show manual approval state', () => {
  const state = reviewReplyModeState({ reviewReplyMode: 'SUGGESTIONS_ONLY', automaticRepliesEnabled: false });
  assert.equal(state.mode, 'SUGGESTIONS_ONLY');
  assert.match(state.description, /manual approval/i);
});
test('inconsistent automatic settings show a warning', () => {
  const state = reviewReplyModeState({ reviewReplyMode: 'AUTOMATIC', automaticRepliesEnabled: true, consentStatus: 'REVOKED', consentVersion: 'v1' });
  assert.equal(state.mode, 'INCONSISTENT');
  assert.ok(state.warning);
});
