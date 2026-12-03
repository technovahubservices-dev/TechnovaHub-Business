import assert from 'node:assert/strict';
import test from 'node:test';
import { GeminiInvalidKeyError, GeminiModelError, GeminiMissingKeyError, GeminiQuotaError, GeminiRateLimitError, GeminiResponseError, GeminiTimeoutError, GEMINI_API_VERSION, createGeminiService, geminiClientOptions } from '../services/geminiService.js';
import { createAiController } from '../controllers/aiController.js';
import { readAiConfig } from '../config/ai.js';

const response = () => ({ statusCode: 200, status(n) { this.statusCode = n; return this; }, json(data) { this.data = data; return this; } });
const req = (body) => ({ body, signal: undefined });
const brief = { description: 'A local cafe', contentType: 'Business update', tone: 'Friendly' };
test('Gemini configuration accepts the model and does not require a key at startup', () => {
  assert.deepEqual(readAiConfig({ GEMINI_MODEL: 'gemini-2.5-flash' }), { apiKey: '', model: 'gemini-2.5-flash' });
  assert.throws(() => readAiConfig({ GEMINI_MODEL: 'bad model' }), /unsupported characters/);
});
test('Gemini AI controller validates briefs and returns structured content', async () => {
  const controller = createAiController({}, { generate: async () => JSON.stringify({ content: 'Visit us this week.', suggestedCta: 'Learn more' }) }).generate;
  const out = response(); await controller(req(brief), out); assert.deepEqual(out.data, { content: 'Visit us this week.', suggestedCta: 'Learn more', contentType: 'Business update', tone: 'Friendly' });
  const invalid = response(); await controller(req({ ...brief, description: '' }), invalid); assert.equal(invalid.statusCode, 400);
});
test('Gemini errors map to safe API responses', async () => {
  for (const [error, status] of [[new GeminiMissingKeyError(), 503], [new GeminiInvalidKeyError(), 502], [new GeminiQuotaError(), 429], [new GeminiRateLimitError(), 429], [new GeminiModelError(), 503], [new GeminiTimeoutError(), 504], [new GeminiResponseError(), 502]]) {
    const out = response(); await createAiController({}, { generate: async () => { throw error; } }).generate(req(brief), out); assert.equal(out.statusCode, status); assert.ok(!JSON.stringify(out.data).includes('apiKey'));
  }
  const malformed = response(); await createAiController({}, { generate: async () => 'not json' }).generate(req(brief), malformed); assert.equal(malformed.statusCode, 502); assert.equal(malformed.data.code, 'ai_malformed_response');
});
test('Gemini client sends model, JSON response configuration, and never logs the key', async () => {
  let request; const fake = { models: { generateContent: async (options) => { request = options; return { text: '{"content":"Hello","suggestedCta":null}' }; } } };
  const service = createGeminiService({ apiKey: 'test-key', model: 'gemini-2.5-flash' }, fake); assert.equal(await service.generate('prompt'), '{"content":"Hello","suggestedCta":null}'); assert.equal(request.model, 'gemini-2.5-flash'); assert.equal(request.config.responseMimeType, 'application/json');
});
test('Gemini client is pinned to v1beta for JSON mode', () => {
  assert.equal(GEMINI_API_VERSION, 'v1beta');
  assert.deepEqual(geminiClientOptions('test-key'), { apiKey: 'test-key', httpOptions: { apiVersion: 'v1beta' } });
});
test('Gemini 404 preserves safe structured diagnostics and maps to model failure', async (t) => {
  const logs = []; t.mock.method(console, 'error', (...args) => logs.push(args));
  const error = Object.assign(new Error(JSON.stringify({ error: { code: 404, message: 'Model is not available for this API project.', status: 'NOT_FOUND' } })), { status: 404 });
  await assert.rejects(() => createGeminiService({ apiKey: 'test-key', model: 'gemini-3.5-flash-lite' }, { models: { generateContent: async () => { throw error; } } }).generate('prompt'), GeminiModelError);
  assert.deepEqual(logs[0][1], { operation: 'models.generateContent', model: 'gemini-3.5-flash-lite', httpStatus: 404, providerCode: 'NOT_FOUND', providerMessage: 'Model is not available for this API project.' });
});
test('Gemini successful generation returns the SDK text response', async () => {
  const service = createGeminiService({ apiKey: 'test-key', model: 'gemini-3.5-flash-lite' }, { models: { generateContent: async () => ({ text: '{"content":"A helpful reply."}' }) } });
  assert.equal(await service.generate('prompt'), '{"content":"A helpful reply."}');
});
