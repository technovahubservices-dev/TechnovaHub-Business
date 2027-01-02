const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const OPENAI_IMAGE_ENDPOINT = 'https://api.openai.com/v1/images/generations';
export const OPENAI_IMAGE_EDIT_ENDPOINT = 'https://api.openai.com/v1/images/edits';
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

export function detectGeneratedImageFormat(buffer) {
  if (!Buffer.isBuffer(buffer)) return null;
  if (buffer.length >= PNG_SIGNATURE.length && buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return 'png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  return null;
}

export function validateGeneratedImage(buffer, expectedFormat, maxBytes = MAX_GENERATED_IMAGE_BYTES) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new OpenAIImageGenerationError('OpenAI did not return an image.', { code: 'openai_image_empty' });
  if (buffer.length > maxBytes) throw new OpenAIImageGenerationError('The generated image exceeds the configured size limit.', { code: 'openai_image_too_large', status: 413 });
  const format = detectGeneratedImageFormat(buffer);
  if (!format) throw new OpenAIImageGenerationError('OpenAI returned bytes that are not a supported image.', { code: 'openai_image_invalid_format', status: 502 });
  if (expectedFormat && format !== expectedFormat) throw new OpenAIImageGenerationError('OpenAI returned an image format different from the configured output format.', { code: 'openai_image_format_mismatch', status: 502 });
  return { buffer, format, mimeType: `image/${format}` };
}

export function validateGeneratedPng(buffer, maxBytes = MAX_GENERATED_IMAGE_BYTES) {
  try {
    const image = validateGeneratedImage(buffer, 'png', maxBytes);
    return image.buffer;
  } catch (error) {
    if (error?.code === 'openai_image_invalid_format') error.code = 'openai_image_invalid_png';
    throw error;
  }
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
  const generate = async ({ prompt, workspace, generationKey, retryLimit, completePoster = false, referenceImage = null } = {}) => {
    if (!configured) throw new OpenAIImageGenerationError('OpenAI image generation is not configured.', { code: 'openai_image_missing_key', status: 503 });
    if (typeof fetchImpl !== 'function') throw new OpenAIImageGenerationError('The server cannot call the OpenAI image API.', { code: 'openai_image_unavailable', status: 503 });
    if (completePoster && (!Buffer.isBuffer(referenceImage?.buffer) || !String(referenceImage?.mimeType || '').startsWith('image/'))) {
      throw new OpenAIImageGenerationError('A workspace logo reference is required for complete-poster generation.', { code: 'openai_image_reference_missing', status: 409 });
    }
    const body = {
      model: settings.imageModel,
      prompt: String(prompt || '').trim().slice(0, 4000),
      n: 1,
      size: settings.imageSize || '1024x1024',
      output_format: settings.imageFormat || 'png',
      quality: settings.imageQuality || 'medium',
      background: settings.imageBackground || 'opaque',
    };
    let lastError;
    const effectiveRetryLimit = completePoster
      ? 0
      : retryLimit === undefined ? Number(settings.retryLimit ?? 0) : Math.max(0, Number(retryLimit) || 0);
    for (let attempt = 0; attempt <= effectiveRetryLimit; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Number(settings.imageTimeoutMs || 120_000));
      try {
        let requestUrl = OPENAI_IMAGE_ENDPOINT;
        let requestBody = JSON.stringify(body);
        const headers = { authorization: `Bearer ${settings.apiKey}` };
        if (completePoster) {
          requestUrl = OPENAI_IMAGE_EDIT_ENDPOINT;
          const form = new FormData();
          for (const [key, value] of Object.entries(body)) form.append(key, String(value));
          form.append('image', new Blob([referenceImage.buffer], { type: referenceImage.mimeType }), String(referenceImage.filename || 'workspace-logo.png'));
          requestBody = form;
        } else {
          headers['content-type'] = 'application/json';
        }
        const response = await fetchImpl(requestUrl, {
          method: 'POST',
          headers,
          body: requestBody,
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
        const image = validateGeneratedImage(Buffer.from(encoded, 'base64'), body.output_format);
        return { ...image, extension: image.format === 'jpeg' ? 'jpeg' : image.format, model: settings.imageModel, workspace, generationKey, requestId: payload.id, usage: payload.usage, cost: payload.cost ?? payload.usage?.cost };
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
  return { configured, model: settings.imageModel, generate, validateGeneratedPng, validateGeneratedImage };
}
