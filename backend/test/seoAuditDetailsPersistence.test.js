import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeCrawl, inspectSeoPage } from '../services/seoAuditAnalysisService.js';
import { createSeoAuditControllerComplete } from '../controllers/seoAuditControllerComplete.js';

test('SEO analysis detects headings in fetched HTML and labels dynamic-only limitation honestly', () => {
  const withHeading = inspectSeoPage('<title>Home</title><h1>Welcome</h1>', 'https://example.com/');
  assert.equal(withHeading.headings, 1);
  assert.equal(withHeading.findings.some((finding) => finding.code === 'missing_headings'), false);
  const withoutHeading = inspectSeoPage('<title>Home</title><div id="app"></div>', 'https://example.com/');
  assert.equal(withoutHeading.findings.find((finding) => finding.code === 'headings_not_evaluated').message, 'JavaScript-rendered headings could not be evaluated from the initial HTML.');
  assert.equal(withoutHeading.findings.some((finding) => finding.code === 'missing_headings'), false);
});

test('SEO analysis reports missing headings and other measurable metadata issues', () => {
  const result = inspectSeoPage('<html><head><title>Home</title><meta name="description" content="A useful page."><link rel="canonical" href="https://example.com/"><script type="application/ld+json">{"@type":"WebSite"}</script></head><body><p>Content</p></body></html>', 'https://example.com/');
  assert.equal(result.jsLikely, false);
  assert.equal(result.findings.find((finding) => finding.code === 'missing_headings').severity, 'WARNING');
  assert.equal(result.score, 47);
  assert.equal(result.findings.some((finding) => finding.code === 'invalid_structured_data'), true);
});

test('SEO analysis keeps JavaScript-rendered heading uncertainty visible while scoring measurable issues', () => {
  const result = inspectSeoPage('<html><head><title>Home</title><meta name="description" content="A useful page."><link rel="canonical" href="https://example.com/"><script type="application/ld+json">{"@type":"WebSite"}</script><script src="/assets/app.js"></script></head><body><div id="root"></div></body></html>', 'https://example.com/');
  const finding = result.findings.find((item) => item.code === 'headings_not_evaluated');
  assert.equal(finding.message, 'JavaScript-rendered headings could not be evaluated from the initial HTML.');
  assert.equal(finding.severity, 'WARNING');
  assert.equal(result.score, 59);
  const crawl = analyzeCrawl({ pages: [{ url: new URL('https://example.com/'), status: 200, contentType: 'text/html', text: '<div id="root"></div><script src="/assets/app.js"></script><title>Home</title><meta name="description" content="A useful page."><link rel="canonical" href="https://example.com/"><script type="application/ld+json">{"@type":"WebSite"}</script>', depth: 0 }], brokenLinks: [] });
  assert.equal(crawl.score, 59);
  assert.equal(crawl.findings[0].message, 'JavaScript-rendered headings could not be evaluated from the initial HTML.');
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
  assert.equal(created.pageFindings[0].findings.length, 5);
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

test('active controller persists failed crawls with the requested location', async () => {
  const created = [];
  const model = { create: async (record) => { created.push(record); return { toObject: () => record }; } };
  const crawler = async () => { throw Object.assign(new Error('The website timed out.'), { status: 504 }); };
  const controller = createSeoAuditControllerComplete(model, crawler);
  const response = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
  await controller.run({ body: { url: 'https://example.com/', locationId: 'location-1' }, workspace: { workspace: { _id: 'workspace-1' }, role: 'business_owner' } }, response);
  assert.equal(response.statusCode, 504);
  assert.equal(created.length, 1);
  assert.equal(created[0].status, 'FAILED');
  assert.equal(created[0].locationId, 'location-1');
});

test('active controller deduplicates one request while allowing a new snapshot key', async () => {
  const records = [];
  let crawls = 0;
  const chain = (value) => ({ lean: async () => value });
  const model = {
    findOne: (query) => chain(records.find((item) => String(item.workspace) === String(query.workspace) && item.idempotencyKey === query.idempotencyKey) || null),
    create: async (record) => { const saved = { _id: `audit-${records.length + 1}`, ...record }; records.push(saved); return { toObject: () => saved }; },
  };
  const crawler = async () => { crawls += 1; return { startUrl: 'https://example.com/', robotsChecked: true, pages: [{ url: new URL('https://example.com/'), status: 200, contentType: 'text/html', text: '<title>Home</title><h1>Home</h1>', depth: 0 }], brokenLinks: [], limits: {} }; };
  const controller = createSeoAuditControllerComplete(model, crawler);
  const request = (key) => ({ body: { url: 'https://example.com' }, headers: { 'idempotency-key': key }, workspace: { workspace: { _id: 'workspace-1' }, role: 'business_owner' } });
  const response = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } });
  const first = response(); await controller.run(request('run-1'), first);
  const replay = response(); await controller.run(request('run-1'), replay);
  const secondSnapshot = response(); await controller.run(request('run-2'), secondSnapshot);
  assert.equal(first.statusCode, 201);
  assert.equal(replay.statusCode, 200);
  assert.equal(replay.body.deduplicated, true);
  assert.equal(secondSnapshot.statusCode, 201);
  assert.equal(records.length, 2);
  assert.equal(crawls, 2);
});

test('active historical comparison keeps one issue stable when severity and wording change', async () => {
  const records = [
    { _id: 'audit-before', workspace: 'workspace-1', locationId: null, url: 'https://example.com/', findings: [{ code: 'missing_title', severity: 'ERROR', message: 'Page title is missing.', url: 'https://example.com/' }] },
    { _id: 'audit-after', workspace: 'workspace-1', locationId: null, url: 'https://example.com/', findings: [{ code: 'missing_title', severity: 'INFO', message: 'The title element needs attention.', url: 'https://example.com/' }] },
  ];
  const model = { findOne: (query) => ({ lean: async () => records.find((item) => item._id === query._id && item.workspace === query.workspace) || null }) };
  const controller = createSeoAuditControllerComplete(model);
  const response = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
  await controller.compare({ query: { leftId: 'audit-before', rightId: 'audit-after' }, workspace: { workspace: { _id: 'workspace-1' }, role: 'business_owner' } }, response);
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.comparison.new.length, 0);
  assert.equal(response.body.comparison.resolved.length, 0);
  assert.equal(response.body.comparison.unchanged.length, 1);
});

test('SEO scoring applies global broken-link penalties and deduplicates findings', () => {
  const result = analyzeCrawl({ pages: [{ url: new URL('https://example.com/'), status: 200, contentType: 'text/html', text: '<title>x</title><h1>x</h1>', depth: 0 }], brokenLinks: [{ url: 'https://example.com/missing', status: 404 }] });
  assert.equal(result.findings.filter((finding) => finding.code === 'broken_links').length, 1);
  assert.equal(result.score, 39);
  assert.equal(new Set(result.recommendations).size, result.recommendations.length);
});

test('SEO HTML analysis exposes image, viewport and JavaScript-shell metadata', () => {
  const result = inspectSeoPage('<html><head><title>Home</title><meta name="viewport" content="width=device-width"></head><body><div id="app"></div><img src="hero.jpg"><h1>Home</h1></body></html>', 'https://example.com/');
  assert.equal(result.images, 1); assert.equal(result.missingAlt, 1); assert.equal(result.viewport, true); assert.equal(result.jsLikely, true);
});
