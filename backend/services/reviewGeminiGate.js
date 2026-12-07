import { createHash, randomUUID } from 'node:crypto';
import { createGeminiService, geminiDiagnostics, geminiFailure, GeminiCooldownError } from './geminiService.js';

// The cooldown and lease cover every review worker using the same Gemini credential.
const acquire = `
  local remaining = redis.call('PTTL', KEYS[1])
  if remaining > 0 then return {remaining, redis.call('GET', KEYS[1])} end
  if redis.call('SET', KEYS[2], ARGV[1], 'NX', 'PX', ARGV[2]) then return {0, ''} end
  return {1000, 'gemini_busy'}
`;
const finish = `
  if redis.call('GET', KEYS[2]) ~= ARGV[1] then return 0 end
  redis.call('DEL', KEYS[2])
  if ARGV[2] ~= '' then
    local failures = redis.call('INCR', KEYS[3])
    redis.call('PEXPIRE', KEYS[3], 86400000)
    local delay = math.max(tonumber(ARGV[3]), math.min(tonumber(ARGV[5]), tonumber(ARGV[4]) * 2 ^ math.min(10, failures - 1)))
    redis.call('PSETEX', KEYS[1], delay, ARGV[2])
    return delay
  end
  redis.call('DEL', KEYS[3])
  return 0
`;

export function createReviewGemini(config, redis, {
  ai = createGeminiService(config), baseDelayMs = 30_000, maxDelayMs = 15 * 60_000,
} = {}) {
  const credential = createHash('sha256').update(config.apiKey).digest('hex').slice(0, 24);
  const key = `{technovahub-review-gemini-${credential}}`;
  const keys = [`${key}:cooldown`, `${key}:lease`, `${key}:failures`];
  async function evalGate(...args) {
    try { return await redis.eval(...args); }
    catch { throw Object.assign(new Error('Review Gemini cooldown storage is unavailable.'), { code: 'review_gemini_gate_unavailable' }); }
  }
  return {
    model: config.model,
    async generate(prompt) {
      const token = randomUUID();
      const [waitMs, code] = await evalGate(acquire, 2, ...keys.slice(0, 2), token, 45_000);
      if (waitMs > 0) throw new GeminiCooldownError(code, new Date(Date.now() + waitMs));
      let result;
      let failure;
      try {
        result = await ai.generate(prompt);
      } catch (error) {
        failure = error;
      }
      const decision = failure && geminiFailure(failure);
      const retryCode = decision?.retryable ? decision.code : '';
      const requestedDelay = Math.max(0, Math.ceil(failure?.retryDelayMs || 0));
      const delay = await evalGate(finish, 3, ...keys, token, retryCode, requestedDelay, baseDelayMs, maxDelayMs);
      if (retryCode) throw new GeminiCooldownError(retryCode, new Date(Date.now() + (delay || baseDelayMs)), false, geminiDiagnostics(failure, { model: config.model }));
      if (failure) throw failure;
      return result;
    },
  };
}
