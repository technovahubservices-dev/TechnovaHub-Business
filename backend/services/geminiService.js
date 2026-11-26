import { GoogleGenAI } from '@google/genai';

export class GeminiMissingKeyError extends Error {}
export class GeminiInvalidKeyError extends Error {}
export class GeminiQuotaError extends Error {}
export class GeminiRateLimitError extends Error {}
export class GeminiModelError extends Error {}
export class GeminiTimeoutError extends Error {}
export class GeminiResponseError extends Error {}
export const GEMINI_API_VERSION = 'v1beta';
export const geminiClientOptions = (apiKey) => ({ apiKey, httpOptions: { apiVersion: GEMINI_API_VERSION } });

function statusOf(error) { return Number(error?.status ?? error?.statusCode ?? error?.code ?? error?.response?.status ?? error?.response?.statusCode ?? error?.error?.status); }
function safeMessage(error) {
  return String(error?.message ?? 'Unknown Gemini provider error')
    .replace(/AIza[0-9A-Za-z_-]+/g, '[redacted-key]')
    .replace(/Bearer\s+[^\s]+/gi, 'Bearer [redacted]')
    .replace(/([?&](?:key|api_key|access_token|token)=)[^&\s]+/gi, '$1[redacted]')
    .slice(0, 500);
}
function logProviderError(error, status) {
  console.error('Gemini provider request failed', {
    name: error?.name || 'Error', status: status || undefined, code: error?.code || undefined, message: safeMessage(error),
  });
}
export function createGeminiService(config, client = config.apiKey ? new GoogleGenAI(geminiClientOptions(config.apiKey)) : null) {
  return { async generate(prompt) {
    if (!config.apiKey || !client) throw new GeminiMissingKeyError('Gemini API key is not configured.');
    let response;
    let timer;
    try {
      response = await Promise.race([
        client.models.generateContent({ model: config.model, contents: prompt, config: { responseMimeType: 'application/json' } }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new GeminiTimeoutError('Gemini timed out.')), 30_000); }),
      ]);
    } catch (error) {
      if (error instanceof GeminiTimeoutError) throw error;
      const status = statusOf(error);
      logProviderError(error, status);
      if (status === 401 || status === 403) throw new GeminiInvalidKeyError('Gemini rejected the API key.');
      if (status === 429) { const message = safeMessage(error).toLowerCase(); throw new (message.includes('quota') || message.includes('exhaust') ? GeminiQuotaError : GeminiRateLimitError)('Gemini rate limit or quota exceeded.'); }
      if (status === 404) throw new GeminiModelError('Gemini model is unavailable.');
      throw error;
    } finally {
      clearTimeout(timer);
    }
    const text = typeof response?.text === 'string' ? response.text : response?.text?.();
    if (typeof text !== 'string' || !text.trim()) throw new GeminiResponseError('Gemini returned no content.');
    return text;
  } };
}
