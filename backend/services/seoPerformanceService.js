const strategies = new Set(['mobile', 'desktop']);

const unavailable = (reason, extra = {}) => ({ status: 'UNAVAILABLE', provider: 'Google PageSpeed Insights', reason, measuredAt: new Date().toISOString(), ...extra });

function metric(result, key) {
  const value = result?.lighthouseResult?.audits?.[key]?.numericValue;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

export async function measurePageSpeed({ url, strategy = 'mobile', apiKey = process.env.PAGESPEED_API_KEY, fetchImpl = globalThis.fetch, timeoutMs = 45_000, signal } = {}) {
  if (String(process.env.SEO_PAGESPEED_ENABLED ?? 'false').toLowerCase() !== 'true') return unavailable('PageSpeed measurement is disabled.');
  if (!apiKey) return unavailable('PAGESPEED_API_KEY is not configured.');
  if (!strategies.has(strategy)) return unavailable('Unsupported PageSpeed strategy.');
  if (typeof fetchImpl !== 'function') return unavailable('The server fetch implementation is unavailable.');
  let target;
  try { target = new URL(String(url)); } catch { return unavailable('The audited URL is invalid.'); }
  const endpoint = new URL('https://www.googleapis.com/pagespeedonline/v5/runPagespeed');
  endpoint.searchParams.set('url', target.toString());
  endpoint.searchParams.set('strategy', strategy);
  endpoint.searchParams.set('key', apiKey);
  const started = Date.now();
  try {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const response = await fetchImpl(endpoint, { signal: requestSignal, headers: { accept: 'application/json', 'user-agent': 'GMBOT-SEO-Audit/1.0' } });
    const body = await response.json().catch(() => null);
    if (!response.ok) return unavailable(`PageSpeed returned HTTP ${response.status}.`, { httpStatus: response.status });
    return {
      status: 'AVAILABLE', provider: 'Google PageSpeed Insights', measuredAt: new Date().toISOString(), strategy,
      fetchTimeMs: Date.now() - started, requestedUrl: target.toString(), finalUrl: body?.lighthouseResult?.finalDisplayedUrl || null,
      metrics: { performanceScore: Number.isFinite(Number(body?.lighthouseResult?.categories?.performance?.score)) ? Math.round(Number(body.lighthouseResult.categories.performance.score) * 100) : null, lcpMs: metric(body, 'largest-contentful-paint'), inpMs: metric(body, 'interaction-to-next-paint'), cls: metric(body, 'cumulative-layout-shift'), fcpMs: metric(body, 'first-contentful-paint'), speedIndexMs: metric(body, 'speed-index'), totalBlockingTimeMs: metric(body, 'total-blocking-time') },
    };
  } catch (error) {
    return unavailable(error?.name === 'TimeoutError' ? 'PageSpeed request timed out.' : 'PageSpeed request failed.', { errorCode: error?.code || error?.name || 'pagespeed_request_failed' });
  }
}

