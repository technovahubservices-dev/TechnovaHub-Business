import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeCrawl, inspectSeoPage, normalizedSeoUrl } from '../services/seoAuditAnalysisService.js';
import { measurePageSpeed } from '../services/seoPerformanceService.js';
import { executeSeoAudit } from '../services/seoAuditJobService.js';
import { renderSeoPage } from '../services/seoBrowserRenderer.js';

const chain = (value) => ({ lean: async () => value });

test('SEO URL normalization preserves protocol, removes tracking noise and sorts meaningful query parameters', () => {
  assert.equal(normalizedSeoUrl('https://Example.com/path/?utm_source=x&b=2&a=1#section'), 'https://example.com/path?a=1&b=2');
  assert.notEqual(normalizedSeoUrl('http://example.com/'), normalizedSeoUrl('https://example.com/'));
});

test('canonical analysis resolves relative URLs and reports conflicting or cross-domain declarations', () => {
  const result = inspectSeoPage('<title>Page</title><link rel="canonical" href="/preferred/"><link rel="canonical" href="https://other.example/page">', 'https://example.com/page');
  assert.equal(result.canonicalUrl, 'https://example.com/preferred');
  assert.equal(result.findings.some((item) => item.code === 'multiple_canonical'), true);
  assert.equal(result.findings.some((item) => item.code === 'canonical_cross_domain'), false);
  const crossDomain = inspectSeoPage('<title>Page</title><link rel="canonical" href="https://other.example/page">', 'https://example.com/page');
  assert.equal(crossDomain.findings.some((item) => item.code === 'canonical_cross_domain'), true);
});

test('duplicate metadata is normalized and non-indexable pages are excluded', () => {
  const result = analyzeCrawl({ pages: [
    { url: new URL('https://example.com/a'), status: 200, contentType: 'text/html', text: '<title>Same   title</title><meta name="description" content="Same description"><h1>A</h1>', depth: 0 },
    { url: new URL('https://example.com/b'), status: 200, contentType: 'text/html', text: '<title> Same title </title><meta name="description" content="Same description"><meta name="robots" content="noindex"><h1>B</h1>', depth: 1 },
  ], robotsStatus: 'CHECKED', sitemapStatus: 'FOUND', httpsStatus: 'AVAILABLE', brokenLinks: [] });
  assert.equal(result.findings.filter((item) => item.code === 'duplicate_title').length, 0);
  assert.equal(result.pages[0].contentFingerprint === result.pages[1].contentFingerprint, false);
  assert.equal(result.scoreVersion, '3.0.0');
  assert.ok(result.coverage.totalChecks >= result.coverage.measuredChecks);
});

test('PageSpeed adapter reports missing configuration without inventing metrics', async () => {
  const previous = process.env.SEO_PAGESPEED_ENABLED;
  const previousKey = process.env.PAGESPEED_API_KEY;
  process.env.SEO_PAGESPEED_ENABLED = 'true';
  delete process.env.PAGESPEED_API_KEY;
  try {
    const result = await measurePageSpeed({ url: 'https://example.com/' });
    assert.equal(result.status, 'UNAVAILABLE');
    assert.equal(result.metrics, undefined);
  } finally {
    if (previous === undefined) delete process.env.SEO_PAGESPEED_ENABLED; else process.env.SEO_PAGESPEED_ENABLED = previous;
    if (previousKey === undefined) delete process.env.PAGESPEED_API_KEY; else process.env.PAGESPEED_API_KEY = previousKey;
  }
});

test('PageSpeed adapter maps only returned provider metrics and records device/timestamp', async () => {
  const previous = process.env.SEO_PAGESPEED_ENABLED;
  process.env.SEO_PAGESPEED_ENABLED = 'true';
  try {
    const result = await measurePageSpeed({ url: 'https://example.com/', apiKey: 'test-key', strategy: 'desktop', fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ lighthouseResult: { finalDisplayedUrl: 'https://example.com/', categories: { performance: { score: 0.91 } }, audits: { 'largest-contentful-paint': { numericValue: 1234 }, 'cumulative-layout-shift': { numericValue: 0.04 } } } }) }) });
    assert.equal(result.status, 'AVAILABLE');
    assert.equal(result.strategy, 'desktop');
    assert.equal(result.metrics.performanceScore, 91);
    assert.equal(result.metrics.lcpMs, 1234);
    assert.equal(result.metrics.cls, 0.04);
    assert.equal(result.metrics.fcpMs, null);
    assert.ok(result.measuredAt);
  } finally {
    if (previous === undefined) delete process.env.SEO_PAGESPEED_ENABLED; else process.env.SEO_PAGESPEED_ENABLED = previous;
  }
});

test('rendered SEO adapter has an explicit disabled state', async () => {
  const previous = process.env.SEO_BROWSER_ENABLED;
  process.env.SEO_BROWSER_ENABLED = 'false';
  try {
    const result = await renderSeoPage({ url: 'https://example.com/', boundary: new URL('https://example.com/'), deadline: Date.now() + 1_000 });
    assert.equal(result.status, 'NOT_ENABLED');
  } finally {
    if (previous === undefined) delete process.env.SEO_BROWSER_ENABLED; else process.env.SEO_BROWSER_ENABLED = previous;
  }
});

test('rendered SEO adapter skips browser work when the configured memory guard is exhausted', async () => {
  const previousEnabled = process.env.SEO_BROWSER_ENABLED;
  const previousMaxRss = process.env.SEO_AUDIT_BROWSER_MAX_RSS_MB;
  process.env.SEO_BROWSER_ENABLED = 'true';
  process.env.SEO_AUDIT_BROWSER_MAX_RSS_MB = '0';
  try {
    const result = await renderSeoPage({ url: 'https://example.com/', boundary: new URL('https://example.com/'), deadline: Date.now() + 1_000 });
    assert.equal(result.status, 'UNAVAILABLE');
    assert.equal(result.errorCategory, 'browser_memory_pressure');
  } finally {
    if (previousEnabled === undefined) delete process.env.SEO_BROWSER_ENABLED; else process.env.SEO_BROWSER_ENABLED = previousEnabled;
    if (previousMaxRss === undefined) delete process.env.SEO_AUDIT_BROWSER_MAX_RSS_MB; else process.env.SEO_AUDIT_BROWSER_MAX_RSS_MB = previousMaxRss;
  }
});

test('SEO job persists progress-compatible measurement fields and provider results', async () => {
  const updates = [];
  const model = {
    findOneAndUpdate: (filter, update) => { updates.push({ filter, update }); return chain(updates.length === 1 ? { _id: 'audit-1', workspace: 'workspace-1', url: 'https://example.com/', status: 'RUNNING', limits: {} } : { _id: 'audit-1', status: 'COMPLETED' }); },
  };
  const result = await executeSeoAudit({ auditId: 'audit-1', workspace: 'workspace-1', model, renderer: async () => ({ status: 'UNAVAILABLE' }), performanceMeasurer: async () => ({ status: 'AVAILABLE', provider: 'test', measuredAt: new Date().toISOString(), metrics: { lcpMs: 1000 } }), crawler: async (_url, options) => { await options.onProgress({ pagesCrawled: 1, pagesDiscovered: 1, currentUrl: 'https://example.com/' }); return { startUrl: 'https://example.com/', robotsStatus: 'CHECKED', sitemapStatus: 'FOUND', httpsStatus: 'AVAILABLE', brokenLinks: [], pages: [{ url: new URL('https://example.com/'), status: 200, contentType: 'text/html', text: '<title>Home</title><h1>Home</h1>', depth: 0, renderStatus: 'UNAVAILABLE' }] }; } });
  assert.equal(result.status, 'COMPLETED');
  assert.equal(updates[0].update.$set.progress.pagesCrawled, 0);
  assert.equal(updates.at(-1).update.$set.performanceMeasurements.status, 'AVAILABLE');
});

