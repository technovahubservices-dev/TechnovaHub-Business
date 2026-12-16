export const MEDIA_PROXY_DEFAULT_TTL_SECONDS = 365 * 24 * 60 * 60;
export const MEDIA_PROXY_MIN_TTL_SECONDS = 5 * 60;
export const MEDIA_PROXY_MAX_TTL_SECONDS = 365 * 24 * 60 * 60;

export function mediaProxyTtlSeconds(env = process.env) {
  const raw = env?.MEDIA_URL_TTL_SECONDS;
  const value = raw === undefined || raw === '' ? MEDIA_PROXY_DEFAULT_TTL_SECONDS : Number(raw);
  if (!Number.isInteger(value) || value < MEDIA_PROXY_MIN_TTL_SECONDS || value > MEDIA_PROXY_MAX_TTL_SECONDS) {
    throw Object.assign(new Error('MEDIA_URL_TTL_SECONDS must be an integer between 300 and 31536000 seconds.'), { code: 'media_proxy_ttl_invalid', status: 503 });
  }
  return value;
}

// Proxy tokens are created when a publication is about to call Google, not
// when the operation is scheduled. The returned TTL therefore covers the
// provider fetch and retries without expiring during a long-delayed schedule.
export function mediaProxyExpirySeconds({ nowMs = Date.now(), scheduledAt, env = process.env } = {}) {
  const base = Math.floor(nowMs / 1000);
  const configured = mediaProxyTtlSeconds(env);
  const scheduled = scheduledAt ? Math.floor(new Date(scheduledAt).getTime() / 1000) : base;
  const target = Number.isFinite(scheduled) ? Math.max(base, scheduled) : base;
  return Math.min(base + configured, target + configured);
}
