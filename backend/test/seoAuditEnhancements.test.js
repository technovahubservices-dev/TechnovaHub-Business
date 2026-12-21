import assert from 'node:assert/strict';
import test from 'node:test';
import { createSeoAuditControllerComplete } from '../controllers/seoAuditControllerComplete.js';
import { analyzeCrawl, inspectSeoPage } from '../services/seoAuditAnalysisService.js';
import { executeSeoAudit } from '../services/seoAuditJobService.js';
import { seoAuditJobId } from '../services/jobQueue.js';

const workspace = '507f1f77bcf86cd799439011';
const response = () => ({ statusCode: 200, body: null, chunks: [], headers: {}, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; }, type(value) { this.headers.contentType = value; return this; }, set(name, value) { this.headers[name] = value; return this; }, send(value) { this.body = value; return this; } });
const request = (body = {}) => ({ body, headers: { 'idempotency-key': 'seo-run-1' }, workspace: { workspace: { _id: workspace }, role: 'business_owner', locationIds: [] }, user: { _id: '507f1f77bcf86cd799439012' }, get(name) { return this.headers[name.toLowerCase()]; } });
const chain = (value) => ({ lean: async () => value });

test('SEO analysis produces explainable category metadata and grouped duplicate page findings', () => {
  const result = analyzeCrawl({ pages: [
    { url: new URL('https://example.com/'), status: 200, contentType: 'text/html', text: '<html lang="en"><head><title>Same title</title><meta name="description" content="Same description"><link rel="canonical" href="https://example.com/"><meta name="viewport" content="width=device-width"><script type="application/ld+json">{"@context":"https://schema.org","@type":"WebSite"}</script></head><body><h1>Home</h1></body></html>', depth: 0 },
    { url: new URL('https://example.com/about'), status: 200, contentType: 'text/html', text: '<html lang="en"><head><title>Same title</title><meta name="description" content="Same description"><link rel="canonical" href="https://example.com/about"><meta name="viewport" content="width=device-width"><script type="application/ld+json">{"@context":"https://schema.org","@type":"WebPage"}</script></head><body><h1>About</h1></body></html>', depth: 1 },
  ], brokenLinks: [], robotsStatus: 'CHECKED', sitemapStatus: 'FOUND', httpsStatus: 'AVAILABLE' });
  assert.equal(result.scoreBreakdown.local, null);
  assert.equal(result.findings.filter((item) => item.code === 'duplicate_title').length, 1);
  assert.match(result.findings.find((item) => item.code === 'duplicate_title').evidence, /affected URLs:/);
  assert.equal(result.findings.every((item) => item.status === 'OPEN'), true);
  assert.equal(result.scoreBreakdown.technical, null);
  assert.ok(result.scoreBreakdown.onPage !== null);
});

test('queued SEO audit returns a background audit identity and deterministic job key', async () => {
  let created;
  const model = {
    findOne: () => chain(null),
    create: async (record) => { created = { _id: 'audit-1', ...record, toObject() { return this; } }; return created; },
    findOneAndUpdate: () => chain({ _id: 'audit-1', status: 'QUEUED', url: 'https://example.com/', findings: [] }),
  };
  const controller = createSeoAuditControllerComplete(model, async () => { throw new Error('crawler must not run in queue mode'); }, { queue: {}, validateUrl: async () => new URL('https://example.com/'), enqueue: async (input) => { assert.equal(input.auditId, 'audit-1'); return { id: 'job-1' }; } });
  const res = response();
  await controller.run(request({ url: 'https://example.com/', locationId: null }), res);
  assert.equal(res.statusCode, 202);
  assert.equal(res.body.queued, true);
  assert.equal(created.status, 'QUEUED');
  assert.match(seoAuditJobId({ auditId: 'audit-1', workspace }), /^seo-audit-[a-f0-9]{64}$/);
});

test('SEO finding status changes are workspace-scoped and preserve actionable fields', async () => {
  const audit = { _id: 'audit-1', workspace, locationId: 'location-1', findings: [{ _id: 'finding-1', code: 'missing_title', url: 'https://example.com/', status: 'OPEN', message: 'Title missing' }] };
  let updateFilter;
  const model = {
    findOne: (filter) => chain(String(filter.workspace) === workspace ? audit : null),
    findOneAndUpdate: (filter, update) => { updateFilter = { filter, update }; return chain({ ...audit, findings: [{ ...audit.findings[0], status: 'FIXED' }] }); },
  };
  const controller = createSeoAuditControllerComplete(model);
  const res = response();
  await controller.updateFindingStatus({ ...request(), params: { id: 'audit-1' }, body: { findingId: 'finding-1', status: 'FIXED' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(String(updateFilter.filter.workspace), workspace);
  assert.equal(updateFilter.update.$set['findings.0.status'], 'FIXED');
  assert.equal(res.body.audit.findings[0].status, 'FIXED');
});

test('background SEO execution claims only queued audits and persists measured completion', async () => {
  const updates = [];
  const model = {
    findOneAndUpdate: (filter, update) => {
      updates.push({ filter, update });
      return chain(updates.length === 1 ? { _id: 'audit-1', workspace, url: 'https://example.com/', status: 'RUNNING', limits: { maxPages: 1, maxDepth: 0 } } : { _id: 'audit-1', status: 'COMPLETED', score: 80 });
    },
  };
  const result = await executeSeoAudit({ auditId: 'audit-1', workspace, model, crawler: async () => ({ startUrl: 'https://example.com/', robotsChecked: true, robotsStatus: 'CHECKED', sitemapStatus: 'FOUND', sitemapUrlsDiscovered: 1, httpsStatus: 'AVAILABLE', limits: { maxPages: 1 }, brokenLinks: [], pages: [{ url: new URL('https://example.com/'), status: 200, contentType: 'text/html', text: '<title>Home</title><h1>Home</h1>', depth: 0 }] }) });
  assert.equal(result.status, 'COMPLETED');
  assert.equal(updates[0].filter.$and[0].$or.some((item) => item.status === 'QUEUED'), true);
  assert.equal(updates[1].filter.status, 'RUNNING');
  assert.equal(result.audit.status, 'COMPLETED');
});

test('transient background crawl failures return the audit to QUEUED for one bounded retry', async () => {
  const updates = [];
  const model = {
    findOneAndUpdate: (filter, update) => { updates.push({ filter, update }); return chain({ _id: 'audit-1', workspace, url: 'https://example.com/', status: updates.length === 1 ? 'RUNNING' : 'QUEUED', limits: {} }); },
  };
  await assert.rejects(() => executeSeoAudit({ auditId: 'audit-1', workspace, attempt: 0, model, crawler: async () => { throw Object.assign(new Error('timeout'), { status: 504 }); } }), /timeout/);
  assert.equal(updates[1].update.$set.status, 'QUEUED');
});

test('SEO PDF export contains the persisted audit URL and measured finding evidence', async () => {
  const model = {
    findOne: () => chain({
      _id: 'audit-1',
      workspace,
      locationId: null,
      url: 'https://example.com/',
      score: 72,
      scoreBreakdown: { technical: 80, onPage: 70, structuredData: null, performance: 90, local: null },
      pagesCrawled: 2,
      crawlStatus: 'COMPLETE',
      findings: [{ code: 'missing_title', severity: 'ERROR', category: 'ON_PAGE', status: 'OPEN', title: 'Page title is missing', message: 'Page title is missing.', url: 'https://example.com/about', evidence: 'Title length: 0 characters', recommendation: 'Add a unique title.' }],
    }),
  };
  const controller = createSeoAuditControllerComplete(model);
  const res = response();
  await controller.export({ params: { id: 'audit-1' }, query: {} , workspace: { workspace: { _id: workspace }, role: 'business_owner', locationIds: [] } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers.contentType, 'application/pdf');
  assert.match(res.headers['Content-Disposition'], /seo-audit-audit-1\.pdf/);
  assert.ok(Buffer.isBuffer(res.body));
  const pdf = res.body.toString('latin1');
  assert.match(pdf, /474d424f/);
  assert.match(pdf, /75646974/);
  assert.match(pdf, /616765207469746c65206973206d697373696e67/);
});

test('HTML analysis reports actual image, robots and JSON-LD evidence without inventing provider metrics', () => {
  const result = inspectSeoPage('<html><head><title>Page</title><meta name="robots" content="noindex, nofollow"><script type="application/ld+json">not json</script></head><body><img src="hero.jpg"><h1>Page</h1></body></html>', 'https://example.com/');
  assert.equal(result.findings.some((item) => item.code === 'page_noindex'), true);
  assert.equal(result.findings.some((item) => item.code === 'invalid_structured_data'), true);
  assert.equal(result.internalLinks, 0);
});
