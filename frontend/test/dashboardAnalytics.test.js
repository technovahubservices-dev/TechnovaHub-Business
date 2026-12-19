import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { analyticsChartRows, analyticsRange, normalizeAnalyticsSeries } from '../src/services/googleAnalyticsUtils.js';

const dashboard = readFileSync(new URL('../src/pages/DashboardPage.jsx', import.meta.url), 'utf8');
const analyticsService = readFileSync(new URL('../src/services/googleAnalytics.js', import.meta.url), 'utf8');

test('Overview invokes the existing scoped analytics API with the selected target and connection', () => {
  assert.match(dashboard, /PostTargetFields target=\{selectedTarget\} onChange=\{updateTarget\}/);
  assert.match(dashboard, /googleAnalytics\.overview\(target, \{ \.\.\.nextRange, timezone: nextTimezone \}, controller\.signal, selectedConnectionId\)/);
  assert.match(analyticsService, /api\.get\('\/google\/analytics\/overview'/);
  assert.match(analyticsService, /businessId: business\.id/);
  assert.match(analyticsService, /accountId: googleId\(account\)/);
  assert.match(analyticsService, /locationId: googleId\(location\)/);
  assert.match(analyticsService, /\.\.\.\(connectionId \? \{ connectionId \} : \{\}\)/);
});

test('Overview date presets use inclusive business-timezone calendar ranges', () => {
  const now = new Date('2026-01-01T19:00:00.000Z');
  const seven = analyticsRange(7, 'Asia/Kolkata', now);
  const thirty = analyticsRange(30, 'Asia/Kolkata', now);
  assert.deepEqual(seven, { startDate: '2025-12-27', endDate: '2026-01-02' });
  assert.deepEqual(thirty, { startDate: '2025-12-04', endDate: '2026-01-02' });
  assert.equal((Date.parse(`${seven.endDate}T00:00:00Z`) - Date.parse(`${seven.startDate}T00:00:00Z`)) / 86400000 + 1, 7);
  assert.equal((Date.parse(`${thirty.endDate}T00:00:00Z`) - Date.parse(`${thirty.startDate}T00:00:00Z`)) / 86400000 + 1, 30);
  assert.match(dashboard, /analyticsRange\(preset, nextTimezone\)/);
});

test('Overview chart rows use returned impression values and preserve unavailable values', () => {
  const series = normalizeAnalyticsSeries([
    { metric: 'BUSINESS_IMPRESSIONS_DESKTOP_SEARCH', values: [{ date: '2026-01-01', value: 4 }, { date: '2026-01-02', value: null }] },
    { metric: 'BUSINESS_IMPRESSIONS_MOBILE_SEARCH', values: [{ date: '2026-01-01', value: 3 }] },
    { metric: 'BUSINESS_IMPRESSIONS_DESKTOP_MAPS', values: [{ date: '2026-01-01', value: 2 }] },
    { metric: 'WEBSITE_CLICKS', values: [{ date: '2026-01-01', value: 99 }] },
  ]);
  const rows = analyticsChartRows(series);
  assert.deepEqual(rows, [
    { date: '2026-01-01', search: 7, maps: 2 },
    { date: '2026-01-02' },
  ]);
  assert.equal(Object.hasOwn(rows[1], 'search'), false);
  assert.match(dashboard, /normalizeAnalyticsSeries\(result\?\.series \|\| \[\]\)/);
  assert.match(dashboard, /analyticsChartRows\(series\)/);
});

test('Overview has explicit target, loading, error, empty and populated states', () => {
  assert.match(dashboard, /status === 'idle'/);
  assert.match(dashboard, /status === 'loading'/);
  assert.match(dashboard, /status === 'error'/);
  assert.match(dashboard, /status === 'ready' && !hasValues/);
  assert.match(dashboard, /status === 'ready' && hasValues/);
  assert.match(dashboard, /Choose a Google location/);
  assert.match(dashboard, /Loading Google analytics/);
  assert.match(dashboard, /No reporting data/);
});

test('Overview prevents stale analytics responses after target changes or unmount', () => {
  assert.match(dashboard, /const controller = new AbortController\(\)/);
  assert.match(dashboard, /controller\.abort\(\)/);
  assert.match(dashboard, /let active = true/);
  assert.match(dashboard, /!controller\.signal\.aborted && active/);
  assert.match(dashboard, /const requestKey = \[/);
  assert.match(dashboard, /analyticsState\.key === requestKey/);
});
