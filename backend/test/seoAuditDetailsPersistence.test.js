import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeCrawl, inspectSeoPage } from '../services/seoAuditAnalysisService.js';
import { createSeoAuditControllerComplete } from '../controllers/seoAuditControllerComplete.js';

test('SEO analysis detects headings in fetched HTML and labels dynamic-only limitation honestly', () => {
  const withHeading = inspectSeoPage('<title>Home</title><h1>Welcome</h1>', 'https://example.com/');
  assert.equal(withHeading.headings, 1);
  assert.equal(withHeading.findings.some((finding) => finding.code === 'missing_headings'), false);
  const withoutHeading = inspectSeoPage('<title>Home</title><div id="app"></div>', 'https://example.com/');
  assert.match(withoutHeading.findings.find((finding) => finding.code === 'missing_headings').message, /fetched HTML/i);
});

test('SEO controller persists crawl metadata and page-level findings', async () => {
  let created;
  const model = {
    create: async (record) => { created = record; return { toObject: () => record }; },
  };
  const crawler = async () => ({
    startUrl: 'https://example.com/', robotsChecked: true, limits: { maxPages: 20, maxDepth: 2 },
    brokenLinks: [], pages: [{ url: new URL('https://example.com/'), status: 200, contentType: 'text/html', text: '<title>Home</title><h1>Welcome</h1>', depth: 0 }],
  });
  const controller = createSeoAuditControllerComplete(model, crawler);
  const response = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
  await controller.run({ body: { url: 'https://example.com/' }, workspace: { workspace: { _id: 'workspace-1' }, role: 'business_owner' } }, response);
  assert.equal(response.statusCode, 201);
  assert.equal(created.robotsChecked, true);
  assert.deepEqual(created.limits, { maxPages: 20, maxDepth: 2 });
  assert.equal(created.pagesCrawled, 1);
  assert.equal(created.pageFindings[0].url, 'https://example.com/');
  assert.equal(created.pageFindings[0].findings.length, 3);
  assert.equal(created.findings.some((finding) => finding.code === 'missing_headings'), false);
});

test('crawl analysis reports partial status and preserves broken link details', () => {
  const result = analyzeCrawl({
    pages: [{ url: new URL('https://example.com/'), status: 200, contentType: 'text/html', text: '<h1>Home</h1>', depth: 0 }, { url: new URL('https://example.com/missing'), status: 404, contentType: 'text/html', text: '', depth: 1 }],
    brokenLinks: [{ url: 'https://example.com/missing', status: 404 }],
  });
  assert.equal(result.crawlStatus, 'PARTIAL');
  assert.equal(result.findings.find((finding) => finding.code === 'broken_links').severity, 'ERROR');
});

test('SEO scoring applies global broken-link penalties and deduplicates findings', () => {
  const result = analyzeCrawl({ pages: [{ url: new URL('https://example.com/'), status: 200, contentType: 'text/html', text: '<title>x</title><h1>x</h1>', depth: 0 }], brokenLinks: [{ url: 'https://example.com/missing', status: 404 }] });
  assert.equal(result.findings.filter((finding) => finding.code === 'broken_links').length, 1);
  assert.equal(result.score, 55);
  assert.equal(new Set(result.recommendations).size, result.recommendations.length);
});

test('SEO HTML analysis exposes image, viewport and JavaScript-shell metadata', () => {
  const result = inspectSeoPage('<html><head><title>Home</title><meta name="viewport" content="width=device-width"></head><body><div id="app"></div><img src="hero.jpg"><h1>Home</h1></body></html>', 'https://example.com/');
  assert.equal(result.images, 1); assert.equal(result.missingAlt, 1); assert.equal(result.viewport, true); assert.equal(result.jsLikely, true);
});
