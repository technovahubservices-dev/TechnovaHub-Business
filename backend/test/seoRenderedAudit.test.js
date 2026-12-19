import assert from 'node:assert/strict';
import test from 'node:test';
import { applyRenderedPage } from '../services/seoCrawlerService.js';
import { analyzeCrawl } from '../services/seoAuditAnalysisService.js';
import { completedSeoAuditFields } from '../services/seoAuditJobService.js';
import { classifySeoBrowserError } from '../services/seoBrowserRenderer.js';

const html = ({ title, description, canonical, heading, copy }) => `<html lang="en"><head><title>${title}</title><meta name="description" content="${description}"><link rel="canonical" href="${canonical}"></head><body><nav>Common navigation</nav><main><h1>${heading}</h1><p>${copy}</p></main><footer>Common footer</footer></body></html>`;
const page = (path, text, renderStatus = 'RENDERED', extra = {}) => ({ url: new URL(`https://example.com${path}`), status: 200, contentType: 'text/html', text, depth: 0, renderStatus, ...extra });

test('rendered extraction preserves route-specific headings and content while excluding common layout', () => {
  const result = analyzeCrawl({
    pages: [
      page('/', html({ title: 'Example home', description: 'Home description', canonical: 'https://example.com/', heading: 'Home', copy: 'Welcome to the home page.' })),
      page('/about', html({ title: 'Example about', description: 'About description', canonical: 'https://example.com/about', heading: 'About', copy: 'Learn about our company and team.' })),
    ],
    brokenLinks: [],
    robotsStatus: 'CHECKED',
    sitemapStatus: 'FOUND',
    httpsStatus: 'AVAILABLE',
  });
  assert.equal(result.pages[0].renderedHeadingCount, 1);
  assert.equal(result.pages[1].renderedHeadingCount, 1);
  assert.notEqual(result.pages[0].contentFingerprint, result.pages[1].contentFingerprint);
  assert.equal(result.pages.some((item) => item.findings.some((finding) => finding.code === 'headings_not_evaluated')), false);
  assert.equal(result.coverage.renderedPages, 2);
  assert.equal(result.coverage.initialHtmlPages, 0);
});

test('renderer output is accepted only when it contains an extractable document', () => {
  const initial = { url: new URL('https://example.com/about'), text: '<html><body><div id="root"></div><script src="/app.js"></script></body></html>' };
  const success = applyRenderedPage(initial, { status: 'RENDERED', html: html({ title: 'About', description: 'About', canonical: 'https://example.com/about', heading: 'About', copy: 'Actual rendered content.' }), url: 'https://example.com/about' });
  assert.equal(success.renderStatus, 'RENDERED');
  assert.equal(success.initialHtml, initial.text);
  assert.match(success.text, /Actual rendered content/);

  const empty = applyRenderedPage(initial, { status: 'RENDERED', html: '<html><head><title>Shell</title></head><body><div id="root"></div></body></html>' });
  assert.equal(empty.renderStatus, 'FAILED');
  assert.equal(empty.renderError, 'rendered_document_has_no_extractable_content');
  assert.equal(empty.text, initial.text);

  const unavailable = applyRenderedPage(initial, { status: 'TIME_LIMIT', reason: 'deadline' });
  assert.equal(unavailable.renderStatus, 'TIME_LIMIT');
});

test('production renderer failures retain a safe category and diagnostic reason', () => {
  const initial = { url: new URL('https://example.com/about'), text: '<html><body><div id="root"></div></body></html>' };
  const unavailable = applyRenderedPage(initial, { status: 'UNAVAILABLE', reason: 'Playwright Chromium executable is missing.', errorCategory: 'chromium_executable_missing', diagnostics: { enabled: true, browserUnavailable: true } });
  assert.equal(unavailable.renderStatus, 'UNAVAILABLE');
  assert.equal(unavailable.renderErrorCategory, 'chromium_executable_missing');
  assert.equal(unavailable.renderError, 'Playwright Chromium executable is missing.');
  const result = analyzeCrawl({ pages: [{ ...initial, ...unavailable, status: 200, contentType: 'text/html', depth: 0 }], brokenLinks: [] });
  const finding = result.pages[0].findings.find((item) => item.code === 'rendered_dom_unavailable');
  assert.match(finding.evidence, /chromium_executable_missing/);
  assert.match(finding.evidence, /Playwright Chromium executable is missing/);
});

test('browser runtime failures are categorized without retaining sensitive error details', () => {
  assert.equal(classifySeoBrowserError(new Error("browserType.launch: Executable doesn't exist at /opt/render/project/src/.cache/chrome")), 'chromium_executable_missing');
  assert.equal(classifySeoBrowserError(new Error('error while loading shared libraries: libnss3.so')), 'linux_browser_dependency_missing');
  assert.equal(classifySeoBrowserError(new Error('page.goto: Timeout 20000ms exceeded')), 'navigation_timeout');
  assert.equal(classifySeoBrowserError(new Error('page crashed')), 'page_crashed_or_closed');
});

test('failed, unavailable and incomplete rendered pages do not report successful rendered coverage', () => {
  const result = analyzeCrawl({
    pages: [page('/', '<html><head><title>Home</title><script src="/app.js"></script></head><body><div id="root"></div></body></html>', 'FAILED', { renderError: 'rendered_hydration_timeout' })],
    brokenLinks: [],
    robotsStatus: 'CHECKED',
    sitemapStatus: 'FOUND',
    httpsStatus: 'AVAILABLE',
  });
  assert.equal(result.coverage.renderedPages, 0);
  assert.equal(result.coverage.initialHtmlPages, 1);
  assert.equal(result.coverage.unavailableChecks, 1);
  assert.equal(result.score, null);
  assert.equal(result.pages[0].findings.some((finding) => finding.code === 'rendered_dom_unavailable'), true);
  assert.equal(result.pages[0].findings.some((finding) => finding.code === 'headings_not_evaluated'), true);
});

test('mixed renderer results are persisted as partial instead of checked', () => {
  const crawl = {
    pages: [
      page('/', html({ title: 'Home', description: 'Home', canonical: 'https://example.com/', heading: 'Home', copy: 'Home content.' })),
      page('/about', '<html><body><div id="root"></div></body></html>', 'FAILED'),
    ],
  };
  assert.equal(completedSeoAuditFields(crawl, analyzeCrawl({ ...crawl, brokenLinks: [] })).renderStatus, 'PARTIAL');
});

test('client-side navigation away from the crawled route is retained as evidence', () => {
  const result = analyzeCrawl({ pages: [page('/about', html({ title: 'Home', description: 'Home', canonical: 'https://example.com/', heading: 'Home', copy: 'Home content.' }), 'RENDERED', { renderedUrl: 'https://example.com/' })], brokenLinks: [] });
  const finding = result.pages[0].findings.find((item) => item.code === 'rendered_route_redirect');
  assert.ok(finding);
  assert.match(finding.evidence, /\/about/);
  assert.match(finding.evidence, /example\.com\/$/);
});

