const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const OPENAI_IMAGE_ENDPOINT = 'https://api.openai.com/v1/images/generations';
export const MAX_GENERATED_IMAGE_BYTES = 10 * 1024 * 1024;

const safeText = (value) => String(value ?? '').replace(/bearer\s+[^\s]+/ig, 'Bearer [redacted]').replace(/https?:\/\/[^\s]+/ig, '[endpoint]').slice(0, 240);
const transientStatus = new Set([408, 409, 429, 500, 502, 503, 504]);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class OpenAIImageGenerationError extends Error {
  constructor(message, { code = 'openai_image_failed', status, retryable = false, diagnostics } = {}) {
    super(message);
    this.name = 'OpenAIImageGenerationError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.diagnostics = diagnostics;
  }
}

export function validateGeneratedPng(buffer, maxBytes = MAX_GENERATED_IMAGE_BYTES) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new OpenAIImageGenerationError('OpenAI did not return an image.', { code: 'openai_image_empty' });
  if (buffer.length > maxBytes) throw new OpenAIImageGenerationError('The generated image exceeds the configured size limit.', { code: 'openai_image_too_large', status: 413 });
  if (buffer.length < PNG_SIGNATURE.length || !buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw new OpenAIImageGenerationError('OpenAI returned an invalid PNG image.', { code: 'openai_image_invalid_png', status: 502 });
  }
  return buffer;
}

function diagnostics(response, body) {
  const error = body?.error || body;
  return {
    httpStatus: response?.status,
    providerCode: safeText(error?.code || error?.type || 'openai_image_error'),
    providerMessage: safeText(error?.message || 'OpenAI image generation failed'),
  };
}

export function createOpenAIImageGenerationService({ config, fetchImpl = globalThis.fetch, sleep = wait, logger = console } = {}) {
  const settings = config || {};
  const configured = Boolean(settings.apiKey);
  const generate = async ({ prompt, workspace, generationKey, retryLimit } = {}) => {
    if (!configured) throw new OpenAIImageGenerationError('OpenAI image generation is not configured.', { code: 'openai_image_missing_key', status: 503 });
    if (typeof fetchImpl !== 'function') throw new OpenAIImageGenerationError('The server cannot call the OpenAI image API.', { code: 'openai_image_unavailable', status: 503 });
    const body = {
      model: settings.imageModel,
      prompt: String(prompt || '').trim().slice(0, 4000),
      n: 1,
      size: '1024x1024',
      output_format: 'png',
      quality: settings.imageQuality || 'medium',
    };
    let lastError;
    const effectiveRetryLimit = retryLimit === undefined ? Number(settings.retryLimit ?? 0) : Math.max(0, Number(retryLimit) || 0);
    for (let attempt = 0; attempt <= effectiveRetryLimit; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Number(settings.imageTimeoutMs || 120_000));
      try {
        const response = await fetchImpl(OPENAI_IMAGE_ENDPOINT, {
          method: 'POST',
          headers: { authorization: `Bearer ${settings.apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        const raw = await response.text();
        let payload;
        try { payload = raw ? JSON.parse(raw) : {}; } catch { payload = {}; }
        if (!response.ok) {
          const detail = diagnostics(response, payload);
          const retryable = transientStatus.has(response.status);
          lastError = new OpenAIImageGenerationError(detail.providerMessage, { code: response.status === 429 ? 'openai_image_rate_limited' : retryable ? 'openai_image_unavailable' : 'openai_image_failed', status: response.status, retryable, diagnostics: detail });
          if (!retryable || attempt >= effectiveRetryLimit) throw lastError;
          await sleep(Math.min(30_000, 1_000 * (2 ** attempt)));
          continue;
        }
        const encoded = payload?.data?.[0]?.b64_json;
        if (typeof encoded !== 'string' || !encoded) throw new OpenAIImageGenerationError('OpenAI returned no image data.', { code: 'openai_image_invalid_response', status: 502 });
        const buffer = validateGeneratedPng(Buffer.from(encoded, 'base64'));
        return { buffer, mimeType: 'image/png', model: settings.imageModel, workspace, generationKey, requestId: payload.id, usage: payload.usage };
      } catch (error) {
        if (error instanceof OpenAIImageGenerationError) {
          lastError = error;
          if (error.retryable && attempt < effectiveRetryLimit) { await sleep(Math.min(30_000, 1_000 * (2 ** attempt))); continue; }
          throw error;
        }
        const timedOut = error?.name === 'AbortError';
        lastError = new OpenAIImageGenerationError(timedOut ? 'OpenAI image generation timed out.' : 'OpenAI image generation request failed.', { code: timedOut ? 'openai_image_timeout' : 'openai_image_unavailable', status: timedOut ? 504 : 503, retryable: true });
        if (attempt >= effectiveRetryLimit) throw lastError;
        await sleep(Math.min(30_000, 1_000 * (2 ** attempt)));
      } finally {
        clearTimeout(timer);
      }
    }
    logger.warn?.('OpenAI image generation exhausted retries', { workspace: workspace ? String(workspace) : undefined, generationKey: generationKey ? String(generationKey) : undefined, code: lastError?.code ?? 'openai_image_failed' });
    throw lastError || new OpenAIImageGenerationError('OpenAI image generation failed.');
  };
  return { configured, model: settings.imageModel, generate, validateGeneratedPng };
}
