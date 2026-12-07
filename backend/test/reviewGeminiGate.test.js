import assert from 'node:assert/strict';
import test from 'node:test';
import { createReviewGemini } from '../services/reviewGeminiGate.js';
import { GeminiCooldownError, GeminiUnavailableError } from '../services/geminiService.js';

test('review Gemini gate preserves sanitized provider diagnostics on retryable failures', async () => {
  const redis = { eval: async (_script, keyCount) => keyCount === 2 ? [0, ''] : 1000 };
  const ai = { generate: async () => { throw Object.assign(new GeminiUnavailableError('temporary provider failure'), { status: 503 }); } };
  const gated = createReviewGemini({ apiKey: 'test-key', model: 'test-model' }, redis, { ai, baseDelayMs: 1, maxDelayMs: 10 });
  await assert.rejects(() => gated.generate('redacted prompt'), (error) => {
    assert.ok(error instanceof GeminiCooldownError);
    assert.equal(error.code, 'gemini_unavailable');
    assert.equal(error.diagnostics.httpStatus, 503);
    return true;
  });
});
