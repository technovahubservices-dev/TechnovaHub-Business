import fs from 'node:fs';
import { sameBoundary, safePublicUrl } from './seoCrawlerService.js';
import { validateRenderedHtml } from './seoRenderedDocumentService.js';
import { processRuntimeDiagnostics } from './processStreamGuard.js';

let browserPromise;
let browserUnavailable = false;
let browserFailure;
let activeRenderContexts = 0;
let browserGeneration = 0;

function enabled() {
  return String(process.env.SEO_BROWSER_ENABLED ?? 'true').toLowerCase() !== 'false';
}

function safeMessage(error, fallback = 'SEO browser renderer failed.') {
  return String(error?.message ?? fallback)
    .replace(/https?:\/\/[^\s]+/gi, '[endpoint]')
    .replace(/bearer\s+[^\s]+/gi, 'Bearer [redacted]')
    .replace(/(?:api[_-]?key|token|secret|password)[=:]?[^\s]+/gi, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

function safeLogUrl(value) {
  try {
    const url = new URL(String(value));
    return `${url.origin}${url.pathname || '/'}`.slice(0, 512);
  } catch {
    return '[invalid-url]';
  }
}

export function classifySeoBrowserError(error) {
  const message = String(error?.message ?? error ?? '').toLowerCase();
  if (error?.code === 'ERR_MODULE_NOT_FOUND' || /cannot find package ['"]playwright/.test(message)) return 'playwright_module_missing';
  if (/executable doesn.t exist|executable.*missing|browser executable|headless-shell/.test(message)) return 'chromium_executable_missing';
  if (/shared librar|cannot open shared object|lib(?:nss|atk|gbm|asound|x11|xkbcommon|drm)/.test(message)) return 'linux_browser_dependency_missing';
  if (/timeout|timed out|exceeded the timeout/.test(message)) return 'navigation_timeout';
  if (/page crashed|target page, context or browser has been closed/.test(message)) return 'page_crashed_or_closed';
  if (/redirected outside the approved domain/.test(message)) return 'redirect_outside_boundary';
  if (/net::err_|navigation|connection refused|dns|socket/.test(message)) return 'navigation_failed';
  return 'browser_render_failed';
}

function browserRuntimeInfo(playwright) {
  let executablePath = null;
  try { executablePath = playwright?.chromium?.executablePath?.() || null; } catch { /* report a null path */ }
  return {
    platform: process.platform,
    architecture: process.arch,
    nodeVersion: process.version,
    processId: process.pid,
    browserPathMode: process.env.PLAYWRIGHT_BROWSERS_PATH === '0' ? 'hermetic' : (process.env.PLAYWRIGHT_BROWSERS_PATH ? 'configured' : 'default-cache'),
    executablePath,
    executableExists: Boolean(executablePath && fs.existsSync(executablePath)),
  };
}

function logDiagnostic(message, { category, url, runtime, error } = {}) {
  console.error(message, {
    category,
    url: url ? safeLogUrl(url) : undefined,
    errorName: error?.name,
    errorCode: error?.code,
    errorMessage: error ? safeMessage(error) : undefined,
    runtime,
  });
}

function recordBrowserFailure(error, category, runtime, generation) {
  const failure = { category, reason: safeMessage(error), runtime };
  if (generation !== browserGeneration) {
    logDiagnostic('SEO browser renderer failure from an abandoned launch', { category, runtime, error });
    return failure;
  }
  browserFailure = failure;
  logDiagnostic('SEO browser renderer unavailable', { category, runtime, error });
  browserUnavailable = true;
  browserPromise = null;
  return failure;
}

function auditDeadlineError() {
  return Object.assign(new Error('The SEO audit exceeded its execution time limit.'), { code: 'seo_audit_execution_timeout', status: 408 });
}

function browserMemoryReserveMb() {
  const configured = Number(process.env.SEO_AUDIT_BROWSER_MEMORY_RESERVE_MB);
  return Number.isFinite(configured) ? Math.min(Math.max(Math.round(configured), 32), 1_024) : 128;
}

function browserMemoryGuard() {
  const runtime = processRuntimeDiagnostics();
  const reserveMb = browserMemoryReserveMb();
  const cgroupLimitMb = runtime.memory.cgroupLimitMb;
  const cgroupCurrentMb = runtime.memory.cgroupCurrentMb;
  const maxRssMb = Number(process.env.SEO_AUDIT_BROWSER_MAX_RSS_MB);
  const cgroupBlocked = Number.isFinite(cgroupLimitMb) && Number.isFinite(cgroupCurrentMb) && cgroupCurrentMb + reserveMb >= cgroupLimitMb;
  const rssBlocked = Number.isFinite(maxRssMb) && runtime.memory.rssMb >= maxRssMb;
  return {
    blocked: cgroupBlocked || rssBlocked,
    reasonCode: cgroupBlocked ? 'cgroup_memory_reserve_exhausted' : (rssBlocked ? 'rss_memory_limit_exhausted' : null),
    reserveMb,
    configuredMaxRssMb: Number.isFinite(maxRssMb) ? maxRssMb : null,
    runtime,
  };
}

async function loadBrowser({ signal, deadline } = {}) {
  if (!enabled()) return null;
  if (browserUnavailable) return null;
  if (!browserPromise) {
    const generation = ++browserGeneration;
    browserPromise = (async () => {
      let playwright;
      try {
        playwright = await import('playwright');
        const runtime = browserRuntimeInfo(playwright);
        console.info('SEO browser runtime check', { ...runtime, resource: processRuntimeDiagnostics() });
        if (!runtime.executableExists) {
          const error = Object.assign(new Error('Playwright Chromium executable is missing.'), { code: 'seo_browser_executable_missing' });
          recordBrowserFailure(error, 'chromium_executable_missing', runtime, generation);
          return null;
        }
        const browser = await playwright.chromium.launch({ headless: true, args: ['--disable-dev-shm-usage', '--disable-gpu'] });
        console.info('SEO browser started', { category: 'browser_started', runtime, launchArgs: ['--disable-dev-shm-usage', '--disable-gpu'], resource: processRuntimeDiagnostics() });
        return browser;
      } catch (error) {
        const runtime = browserRuntimeInfo(playwright);
        recordBrowserFailure(error, classifySeoBrowserError(error), runtime, generation);
        return null;
      }
    })();
  }
  const remainingMs = Number.isFinite(Number(deadline)) ? Number(deadline) - Date.now() : null;
  if (remainingMs !== null && remainingMs <= 0) throw auditDeadlineError();
  if (!signal && remainingMs === null) return browserPromise;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      callback(value);
    };
    const onAbort = () => finish(reject, signal.reason || Object.assign(new Error('The SEO audit was aborted.'), { code: 'seo_audit_aborted' }));
    if (signal?.aborted) return onAbort();
    if (remainingMs !== null) timer = setTimeout(() => finish(reject, auditDeadlineError()), remainingMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    browserPromise.then((browser) => finish(resolve, browser), (error) => finish(reject, error));
  });
}

export function getSeoBrowserDiagnostics() {
  return {
    enabled: enabled(),
    browserUnavailable,
    browserStarted: Boolean(browserPromise && !browserUnavailable),
    failure: browserFailure ? { category: browserFailure.category, reason: browserFailure.reason, runtime: browserFailure.runtime } : null,
  };
}

/**
 * Optional rendered-DOM audit boundary. Playwright is intentionally loaded only
 * when a worker performs an audit, so installations that do not enable browser
 * rendering can still run the safe HTTP auditor and report the limitation.
 */
export async function renderSeoPage({ url, boundary, deadline, signal }) {
  if (!enabled()) return { status: 'NOT_ENABLED', reason: 'SEO_BROWSER_ENABLED=false', errorCategory: 'renderer_disabled' };
  if (signal?.aborted) throw signal.reason || Object.assign(new Error('The SEO audit was aborted.'), { code: 'seo_audit_aborted' });
  if (Date.now() >= deadline) return { status: 'TIME_LIMIT', reason: 'SEO audit deadline expired before browser launch.', errorCategory: 'audit_deadline_exceeded' };
  const memoryGuard = browserMemoryGuard();
  if (memoryGuard.blocked) {
    console.warn('SEO browser render skipped due to memory pressure', { category: 'browser_memory_pressure', reasonCode: memoryGuard.reasonCode, url: safeLogUrl(url), reserveMb: memoryGuard.reserveMb, runtime: memoryGuard.runtime });
    await closeSeoBrowser();
    return { status: 'UNAVAILABLE', reason: 'Browser rendering was skipped because the worker is near its memory limit.', errorCategory: 'browser_memory_pressure', diagnostics: memoryGuard.runtime };
  }
  const browser = await loadBrowser({ signal, deadline });
  if (!browser) return { status: 'UNAVAILABLE', reason: browserFailure?.reason || 'Playwright Chromium is unavailable in the worker runtime.', errorCategory: browserFailure?.category || 'browser_unavailable', diagnostics: getSeoBrowserDiagnostics() };
  if (signal?.aborted) throw signal.reason || auditDeadlineError();
  if (Date.now() >= deadline) throw auditDeadlineError();

  const started = Date.now();
  let context;
  let page;
  let response;
  let pageCrashed = false;
  let abortHandler;
  const renderStarted = Date.now();
  let renderContextAcquired = false;
  try {
    context = await browser.newContext({ userAgent: 'GMBOT-SEO-Audit/1.0 (rendered)' });
    page = await context.newPage();
    activeRenderContexts += 1;
    renderContextAcquired = true;
    console.info('SEO browser render started', { category: 'render_started', url: safeLogUrl(url), activeRenderContexts, runtime: processRuntimeDiagnostics() });
    page.on('crash', () => { pageCrashed = true; });
    if (signal) {
      abortHandler = () => { void page?.close?.().catch?.(() => {}); void context?.close?.().catch?.(() => {}); };
      signal.addEventListener('abort', abortHandler, { once: true });
    }
    await context.route('**/*', async (route) => {
      if (signal?.aborted) return route.abort('blockedbyclient');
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
    const remainingAfterLaunch = Math.max(100, deadline - Date.now());
    response = await page.goto(String(url), { waitUntil: 'domcontentloaded', timeout: Math.min(Number(process.env.SEO_BROWSER_TIMEOUT_MS) || 20_000, 30_000, remainingAfterLaunch) });
    const hydrationTimeout = Math.min(Number(process.env.SEO_BROWSER_HYDRATION_TIMEOUT_MS) || 8_000, 15_000, Math.max(100, deadline - Date.now()));
    let hydrationReady = true;
    try {
      await page.waitForFunction(() => {
        const root = document.querySelector('#root, #app, [data-reactroot]');
        const container = root?.children.length ? root : document.body;
        const text = String(container?.innerText || container?.textContent || '').replace(/\s+/g, ' ').trim();
        const headings = container?.querySelectorAll?.('h1, h2, h3, h4, h5, h6').length || 0;
        return Boolean(container && (text.split(/\s+/).filter(Boolean).length >= 3 || headings > 0));
      }, undefined, { timeout: hydrationTimeout });
    } catch (error) {
      hydrationReady = false;
      logDiagnostic('SEO browser hydration wait timed out', { category: 'hydration_timeout', url, error });
    }
    await page.waitForLoadState('networkidle', { timeout: 2_000 }).catch(() => {});
    const finalUrl = await safePublicUrl(page.url());
    if (!sameBoundary(finalUrl, boundary, { allowProtocolUpgrade: true })) throw Object.assign(new Error('The rendered page redirected outside the approved domain.'), { status: 422 });
    const html = await page.content();
    const validation = validateRenderedHtml(html);
    if (!validation.valid) {
      const error = Object.assign(new Error(validation.reason), { code: 'rendered_content_empty' });
      logDiagnostic('SEO browser DOM extraction failed', { category: 'rendered_content_empty', url, runtime: { visibleWords: validation.evidence.visibleWords, headings: validation.evidence.headings }, error });
      return { status: 'FAILED', reason: validation.reason, errorCategory: 'rendered_content_empty', url: finalUrl.toString(), statusCode: response?.status?.() ?? null, renderTimeMs: Date.now() - started };
    }
    return { status: 'RENDERED', html, url: finalUrl.toString(), statusCode: response?.status?.() ?? null, renderTimeMs: Date.now() - started, extraction: { visibleWords: validation.evidence.visibleWords, headings: validation.evidence.headings, hydrationReady } };
  } catch (error) {
    const category = pageCrashed ? 'page_crashed_or_closed' : classifySeoBrowserError(error);
    logDiagnostic('SEO browser page render failed', { category, url, error });
    return { status: 'FAILED', reason: safeMessage(error), errorCategory: category, url: page?.url?.() || String(url), statusCode: response?.status?.() ?? null, renderTimeMs: Date.now() - started };
  } finally {
    if (signal && abortHandler) signal.removeEventListener('abort', abortHandler);
    await page?.close?.().catch?.(() => {});
    await context?.close?.().catch?.(() => {});
    if (renderContextAcquired) activeRenderContexts = Math.max(0, activeRenderContexts - 1);
    console.info('SEO browser render cleanup', { category: 'render_cleanup', url: safeLogUrl(url), cleanupElapsedMs: Date.now() - renderStarted, activeRenderContexts, runtime: processRuntimeDiagnostics() });
  }
}

export async function closeSeoBrowser({ timeoutMs = 5_000 } = {}) {
  const started = Date.now();
  const pendingBrowser = browserPromise;
  browserGeneration += 1;
  browserPromise = null;
  browserUnavailable = false;
  browserFailure = undefined;
  let browser = null;
  if (pendingBrowser) {
    const timeout = new Promise((resolve) => setTimeout(() => resolve(null), Math.max(100, Number(timeoutMs) || 5_000)));
    browser = await Promise.race([pendingBrowser.catch(() => null), timeout]);
    if (browser) await browser.close?.().catch?.(() => {});
    else void pendingBrowser.then((lateBrowser) => lateBrowser?.close?.().catch?.(() => {})).catch(() => {});
  }
  console.info('SEO browser closed', { category: 'browser_closed', hadBrowser: Boolean(browser), pendingBrowser: Boolean(pendingBrowser), elapsedMs: Date.now() - started, activeRenderContexts, runtime: processRuntimeDiagnostics() });
}
