import { sameBoundary, safePublicUrl } from './seoCrawlerService.js';

let browserPromise;
let browserUnavailable = false;

function enabled() {
  return String(process.env.SEO_BROWSER_ENABLED ?? 'true').toLowerCase() !== 'false';
}

async function loadBrowser() {
  if (!enabled()) return null;
  if (browserUnavailable) return null;
  browserPromise ??= (async () => {
    try {
      const playwright = await import('playwright');
      return await playwright.chromium.launch({ headless: true });
    } catch (error) {
      browserPromise = null;
      if (error?.code === 'ERR_MODULE_NOT_FOUND' || /Cannot find package ['"]playwright|Executable doesn't exist|browserType\.launch/i.test(String(error?.message))) { browserUnavailable = true; return null; }
      throw Object.assign(new Error('The browser renderer could not start.'), { code: 'seo_browser_start_failed', cause: error });
    }
  })();
  return browserPromise;
}

/**
 * Optional rendered-DOM audit boundary. Playwright is intentionally loaded only
 * when a worker performs an audit, so installations that do not enable browser
 * rendering can still run the safe HTTP auditor and report the limitation.
 */
export async function renderSeoPage({ url, boundary, deadline }) {
  if (!enabled()) return { status: 'NOT_ENABLED', reason: 'SEO_BROWSER_ENABLED=false' };
  const browser = await loadBrowser();
  if (!browser) return { status: 'UNAVAILABLE', reason: 'Playwright or its Chromium runtime is not installed in the worker environment.' };
  if (Date.now() >= deadline) return { status: 'TIME_LIMIT' };

  const context = await browser.newContext({ userAgent: 'GMBOT-SEO-Audit/1.0 (rendered)' });
  const page = await context.newPage();
  const started = Date.now();
  let response;
  try {
    await context.route('**/*', async (route) => {
      const requestUrl = route.request().url();
      const resourceType = route.request().resourceType();
      try {
        const safe = await safePublicUrl(requestUrl);
        if (!sameBoundary(safe, boundary, { allowProtocolUpgrade: true }) && !['script', 'stylesheet', 'image', 'font', 'media'].includes(resourceType)) return route.abort('blockedbyclient');
        return route.continue();
      } catch {
        return route.abort('blockedbyclient');
      }
    });
    response = await page.goto(String(url), { waitUntil: 'domcontentloaded', timeout: Math.max(1_000, Math.min(Number(process.env.SEO_BROWSER_TIMEOUT_MS) || 20_000, 30_000)) });
    await page.waitForLoadState('networkidle', { timeout: 2_000 }).catch(() => {});
    const finalUrl = await safePublicUrl(page.url());
    if (!sameBoundary(finalUrl, boundary, { allowProtocolUpgrade: true })) throw Object.assign(new Error('The rendered page redirected outside the approved domain.'), { status: 422 });
    return { status: 'RENDERED', html: await page.content(), url: finalUrl.toString(), statusCode: response?.status?.() ?? null, renderTimeMs: Date.now() - started };
  } finally {
    await page.close().catch(() => {});
    await context.close().catch(() => {});
  }
}

export async function closeSeoBrowser() {
  const browser = await browserPromise?.catch?.(() => null);
  browserPromise = null;
  browserUnavailable = false;
  await browser?.close?.().catch?.(() => {});
}

