import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { analyticsErrorMessage, dateInTimeZone, normalizeAnalyticsSeries, normalizePostOperationCounts, rangeStartInTimeZone } from '../src/services/googleAnalyticsUtils.js';
import { collectKeywordPages } from '../src/services/googleAnalyticsPagination.js';

test('analytics preserves genuine zero operation counts and normalizes persisted counts', () => {
  assert.deepEqual(normalizePostOperationCounts({ scheduled: 0, publishing: 1, published: '3', failed: 2, blocked: 0, uncertain: 1, reconciliationPending: 0 }), {
    scheduled: 0,
    publishing: 1,
    published: 3,
    failed: 2,
    blocked: 0,
    uncertain: 1,
    reconciliationPending: 0,
  });
});

test('analytics distinguishes missing publication counts from a genuine all-zero result', () => {
  assert.equal(normalizePostOperationCounts(null), null);
  assert.deepEqual(normalizePostOperationCounts({}), { scheduled: 0, publishing: 0, published: 0, failed: 0, blocked: 0, uncertain: 0, reconciliationPending: 0 });
});

test('analytics display logic preserves zero and represents unavailable values separately', () => {
  const source = readFileSync(new URL('../src/pages/AnalyticsPage.jsx', import.meta.url), 'utf8');
  assert.match(source, /value === null \? '—'/);
  assert.match(source, /values\.length \? values\.reduce/);
  assert.doesNotMatch(source, /item\.value === null \? 0/);
});

test('analytics errors distinguish permission, rate-limit and temporary failures', () => {
  assert.match(analyticsErrorMessage({ response: { status: 403, data: { code: 'analytics_permission_required' } } }), /grant/);
  assert.match(analyticsErrorMessage({ response: { status: 429, data: { code: 'analytics_rate_limited' } } }), /rate limit/);
  assert.match(analyticsErrorMessage({ response: { status: 502, data: { code: 'analytics_unavailable' } } }), /temporarily unavailable/);
});

test('analytics date ranges use the selected business timezone calendar', () => {
  const instant = new Date('2026-01-01T19:00:00.000Z');
  assert.equal(dateInTimeZone(instant, 'Asia/Kolkata'), '2026-01-02');
  assert.equal(dateInTimeZone(instant, 'America/New_York'), '2026-01-01');
  assert.equal(rangeStartInTimeZone(7, 'Asia/Kolkata', instant), '2025-12-27');
});

test('analytics frontend normalizes duplicate daily points once for both charts and totals', () => {
  const normalized = normalizeAnalyticsSeries([
    { metric: 'WEBSITE_CLICKS', values: [{ date: '2026-01-02', value: 2 }, { date: '2026-01-02', value: 9 }] },
    { metric: 'WEBSITE_CLICKS', values: [{ date: '2026-01-01', value: 0 }] },
  ]);
  assert.deepEqual(normalized[0].values, [{ date: '2026-01-02', value: 9 }, { date: '2026-01-01', value: 0 }].sort((a, b) => a.date.localeCompare(b.date)));
});

test('analytics page resets keyword cursors for every query context change', () => {
  const source = readFileSync(new URL('../src/pages/AnalyticsPage.jsx', import.meta.url), 'utf8');
  assert.match(source, /contextKey = \[selectedConnectionId/);
  assert.match(source, /pagesByContext/);
  assert.match(source, /timezone \}/);
  assert.match(source, /row\.search = \(row\.search \?\? 0\) \+ v\.value/);
});

test('keyword pagination collects every page and preserves threshold values', async () => {
  const calls = [];
  const result = await collectKeywordPages(async (pageToken) => {
    calls.push(pageToken);
    return pageToken
      ? { keywords: [{ keyword: 'second', value: null, threshold: '15' }] }
      : { keywords: [{ keyword: 'first', value: '43', threshold: null }], nextPageToken: 'page-2' };
  });
  assert.deepEqual(calls, [undefined, 'page-2']);
  assert.deepEqual(result.keywords, [
    { keyword: 'first', value: '43', threshold: null },
    { keyword: 'second', value: null, threshold: '15' },
  ]);
  assert.equal(result.nextPageToken, null);
  assert.deepEqual(result.keywordCoverage, { complete: true, pagesFetched: 2, reasonCode: 'complete' });
});

test('keyword pagination bounds repeated pages without silently claiming completeness', async () => {
  let calls = 0;
  const result = await collectKeywordPages(async () => {
    calls += 1;
    return { keywords: [{ keyword: `page-${calls}`, value: null, threshold: '15' }], nextPageToken: 'same-token' };
  }, undefined, { maxPages: 3 });
  assert.equal(calls, 2);
  assert.equal(result.keywordCoverage.complete, false);
  assert.equal(result.keywordCoverage.reasonCode, 'repeated_page_token');
  assert.equal(result.keywords.length, 2);
});
