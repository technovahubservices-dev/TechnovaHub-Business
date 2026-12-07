import { GoogleGenAI } from '@google/genai';

export class GeminiMissingKeyError extends Error {}
export class GeminiInvalidKeyError extends Error {}
export class GeminiQuotaError extends Error {}
export class GeminiRateLimitError extends Error {}
export class GeminiModelError extends Error {}
export class GeminiTimeoutError extends Error {}
export class GeminiResponseError extends Error {}
export class GeminiUnavailableError extends Error {}
export class GeminiCooldownError extends Error {
  constructor(code, nextRetryAt, deferred = true, diagnostics = undefined) {
    super(code);
    this.code = code;
    this.nextRetryAt = nextRetryAt;
    this.deferred = deferred;
    this.diagnostics = diagnostics;
  }
}
export const GEMINI_API_VERSION = 'v1beta';
export const geminiClientOptions = (apiKey) => ({ apiKey, httpOptions: { apiVersion: GEMINI_API_VERSION } });
export const isGeminiConfigurationFailure = (code) => ['gemini_configuration', 'gemini_missing_key', 'gemini_invalid_key', 'gemini_model_unavailable'].includes(code);

function statusOf(error) { return Number(error?.status ?? error?.statusCode ?? error?.code ?? error?.response?.status ?? error?.response?.statusCode ?? error?.error?.status); }
function structuredProviderError(error) {
  let body = error?.response?.data ?? error?.response?.body ?? error?.error;
  if (!body && typeof error?.message === 'string') {
    try { body = JSON.parse(error.message); } catch { body = null; }
  }
  const details = body?.error ?? body;
  const code = details?.status ?? details?.code ?? error?.response?.statusText;
  const message = typeof details?.message === 'string' ? details.message : undefined;
  return { code: typeof code === 'string' || Number.isInteger(code) ? code : undefined, message: message?.replace(/(api[_ -]?key|access[_ -]?token|bearer)\s*[:=]?\s*[^\s,;]+/gi, '$1=[redacted]').replace(/https?:\/\/[^\s]+/gi, '[endpoint]').slice(0, 240) };
}
export function geminiDiagnostics(error, { model, operation = 'models.generateContent' } = {}) {
  const provider = structuredProviderError(error);
  return { operation, model, httpStatus: statusOf(error) || undefined, providerCode: provider.code, providerMessage: provider.message };
}
function retryAfterMs(value) {
  if (!value) return 0;
  const seconds = Number(value);
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, delay) : 0;
}

function retryDelayFromError(error) {
  const header = error?.response?.headers?.get?.('retry-after') ?? error?.headers?.['retry-after'];
  let body;
  try { body = JSON.parse(error.message); } catch { return retryAfterMs(header); }
  const details = body?.error?.details;
  const retryInfo = Array.isArray(details) ? details.find((detail) => detail?.['@type'] === 'type.googleapis.com/google.rpc.RetryInfo') : null;
  const seconds = Number(retryInfo?.retryDelay?.match(/^(\d+(?:\.\d+)?)s$/)?.[1]);
  return Math.max(retryAfterMs(header), Number.isFinite(seconds) ? seconds * 1000 : 0);
}

export function geminiFailure(error) {
  const status = statusOf(error);
  if (error instanceof GeminiCooldownError) return { code: error.code, retryable: true, nextRetryAt: error.nextRetryAt, deferred: error.deferred };
  if (error instanceof GeminiRateLimitError || error instanceof GeminiQuotaError || status === 429) return { code: 'gemini_rate_limited', retryable: true };
  if (error instanceof GeminiTimeoutError) return { code: 'gemini_timeout', retryable: true };
  if (error instanceof GeminiUnavailableError || [408, 500, 502, 503, 504].includes(status)) return { code: 'gemini_unavailable', retryable: true };
  if (error instanceof GeminiMissingKeyError) return { code: 'gemini_missing_key' };
  if (error instanceof GeminiInvalidKeyError) return { code: 'gemini_invalid_key' };
  if (error instanceof GeminiModelError) return { code: 'gemini_model_unavailable' };
  if (error instanceof GeminiResponseError || error?.code === 'invalid_generation') return { code: 'invalid_generation' };
  return { code: 'gemini_generation_failed' };
}

export function createGeminiService(config, client = config.apiKey ? new GoogleGenAI(geminiClientOptions(config.apiKey)) : null) {
  return { model: config.model, async generate(prompt) {
    if (!config.apiKey || !client) throw new GeminiMissingKeyError('Gemini API key is not configured.');
    let response;
    let timer;
    let retryAfter = 0;
    const controller = new AbortController();
    try {
      response = await Promise.race([
        client.models.generateContent({
          model: config.model, contents: prompt,
          config: {
            responseMimeType: 'application/json',
            abortSignal: controller.signal,
            httpOptions: { fetch: async (...args) => {
              const result = await fetch(...args);
              if (!result.ok) retryAfter = retryAfterMs(result.headers.get('retry-after'));
              return result;
            } },
          },
        }),
        new Promise((_, reject) => { timer = setTimeout(() => {
          reject(new GeminiTimeoutError('Gemini timed out.'));
          controller.abort();
        }, 30_000); }),
      ]);
    } catch (error) {
      if (error instanceof GeminiTimeoutError) throw error;
      const status = statusOf(error);
      console.error('Gemini provider request failed', geminiDiagnostics(error, { model: config.model }));
      const retryDelayMs = Math.max(retryAfter, retryDelayFromError(error));
      if (status === 401 || status === 403) throw new GeminiInvalidKeyError('Gemini rejected the API key.');
      if (status === 429) {
        const ErrorClass = /quota|exhaust/i.test(String(error?.message)) ? GeminiQuotaError : GeminiRateLimitError;
        throw Object.assign(new ErrorClass('Gemini rate limit or quota exceeded.'), { retryDelayMs });
      }
      if (status === 404) throw new GeminiModelError('Gemini model is unavailable.');
      if ([408, 500, 502, 503, 504].includes(status) || error instanceof TypeError) {
        throw Object.assign(new GeminiUnavailableError('Gemini is temporarily unavailable.'), { retryDelayMs });
      }
      if (status === 400 && /API_KEY_INVALID/.test(error?.message ?? '')) throw new GeminiInvalidKeyError('Gemini rejected the API key.');
      throw error;
    } finally {
      clearTimeout(timer);
    }
    const text = typeof response?.text === 'string' ? response.text : response?.text?.();
    if (typeof text !== 'string' || !text.trim()) throw new GeminiResponseError('Gemini returned no content.');
    return text;
  } };
}
