const DEFAULT_IMAGE_MODEL = 'gpt-image-2.6-flare';
const DEFAULT_IMAGE_SIZE = '1024x1024';
const DEFAULT_IMAGE_FORMAT = 'png';
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_RETRY_LIMIT = 2;
const DEFAULT_TEXT_DAILY_LIMIT = 100;
const DEFAULT_IMAGE_DAILY_LIMIT = 25;

function integerEnv(env, name, fallback, { min = 0, max = 1_000_000 } = {}) {
  const value = env[name];
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  return parsed;
}

export function readOpenAIConfig(env = process.env) {
  const apiKey = (env.OPENAI_API_KEY || '').trim();
  const imageModel = (env.OPENAI_IMAGE_MODEL || DEFAULT_IMAGE_MODEL).trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(imageModel)) throw new Error('OPENAI_IMAGE_MODEL contains unsupported characters.');
  const imageQuality = (env.OPENAI_IMAGE_QUALITY || 'medium').trim().toLowerCase();
  if (!['auto', 'low', 'medium', 'high', 'xhigh', 'max'].includes(imageQuality)) throw new Error('OPENAI_IMAGE_QUALITY must be auto, low, medium, high, xhigh, or max.');
  const imageSize = (env.OPENAI_IMAGE_SIZE || DEFAULT_IMAGE_SIZE).trim().toLowerCase();
  if (!['auto', '1024x1024', '1536x1024', '1024x1536'].includes(imageSize)) throw new Error('OPENAI_IMAGE_SIZE must be auto, 1024x1024, 1536x1024, or 1024x1536.');
  const imageFormat = (env.OPENAI_IMAGE_FORMAT || DEFAULT_IMAGE_FORMAT).trim().toLowerCase();
  if (!['png', 'jpeg', 'webp'].includes(imageFormat)) throw new Error('OPENAI_IMAGE_FORMAT must be png, jpeg, or webp.');
  return {
    apiKey,
    imageModel,
    imageQuality,
    imageSize,
    imageFormat,
    imageBackground: 'opaque',
    imageTimeoutMs: integerEnv(env, 'AI_GENERATION_TIMEOUT_MS', DEFAULT_TIMEOUT_MS, { min: 5_000, max: 300_000 }),
    retryLimit: integerEnv(env, 'AI_GENERATION_RETRY_LIMIT', DEFAULT_RETRY_LIMIT, { min: 0, max: 5 }),
    maxTextGenerationsPerDay: integerEnv(env, 'AI_MAX_TEXT_GENERATIONS_PER_DAY', DEFAULT_TEXT_DAILY_LIMIT, { min: 0, max: 100_000 }),
    maxImageGenerationsPerDay: integerEnv(env, 'AI_MAX_IMAGE_GENERATIONS_PER_DAY', DEFAULT_IMAGE_DAILY_LIMIT, { min: 0, max: 100_000 }),
  };
}

export { DEFAULT_IMAGE_MODEL };
