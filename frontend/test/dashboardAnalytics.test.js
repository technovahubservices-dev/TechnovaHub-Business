import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import test from 'node:test';
import { analyticsChartRows, analyticsRange, normalizeAnalyticsSeries } from '../src/services/googleAnalyticsUtils.js';

const dashboard = readFileSync(new URL('../src/pages/DashboardPage.jsx', import.meta.url), 'utf8');
const analyticsService = readFileSync(new URL('../src/services/googleAnalytics.js', import.meta.url), 'utf8');
const directoryHook = readFileSync(new URL('../src/hooks/useGoogleDirectory.js', import.meta.url), 'utf8');
const targetFields = readFileSync(new URL('../src/components/PostTargetFields.jsx', import.meta.url), 'utf8');
const branding = readFileSync(new URL('../src/config/branding.js', import.meta.url), 'utf8');
const brandComponent = readFileSync(new URL('../src/components/ui.jsx', import.meta.url), 'utf8');
const authPage = readFileSync(new URL('../src/pages/AuthPage.jsx', import.meta.url), 'utf8');
const indexHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const favicon = readFileSync(new URL('../public/gmbot-logo.png', import.meta.url));
const appCss = readFileSync(new URL('../src/App.css', import.meta.url), 'utf8');
const indexCss = readFileSync(new URL('../src/index.css', import.meta.url), 'utf8');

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

test('Overview target selectors use the selected connection and cascade account to location', () => {
  assert.match(directoryHook, /selectedConnectionId/);
  assert.match(directoryHook, /const enabled = active && Boolean\(selectedConnectionId\)/);
  assert.match(directoryHook, /const connectionId = selectedConnectionId;/);
  assert.doesNotMatch(directoryHook, /selectedConnectionId \|\| connection\?\.connectionId/);
  assert.match(directoryHook, /loaders\[resource\]\(\{ pageToken, accountId, connectionId \}/);
  assert.match(targetFields, /useGoogleDirectory\('accounts'/);
  assert.match(targetFields, /useGoogleDirectory\('locations', \{ accountId: googleId\(target\.account\)/);
  assert.match(targetFields, /active: Boolean\(target\.business\) && hasSelectedConnection/);
  assert.match(targetFields, /active: Boolean\(target\.account\) && hasSelectedConnection/);
  assert.match(targetFields, /Select a Google connection above to choose a Google account/);
  assert.match(targetFields, /choose=\{\(account\) => onChange\(\{ \.\.\.target, account, location: null \}\)\}/);
  assert.match(targetFields, /choose=\{\(location\) => onChange\(\{ \.\.\.target, location \}\)\}/);
  assert.doesNotMatch(targetFields, /options\[0\]/);
  assert.match(dashboard, /const \[targetState, setTargetState\] = useState/);
  assert.match(dashboard, /targetState\.connectionId === selectedConnectionId/);
  assert.match(dashboard, /targetState\.workspaceId === activeWorkspace\?\.id/);
  assert.match(dashboard, /account: null,\s+location: null/);
});

test('Overview does not label an incomplete target as UTC and refreshes the configured timezone', () => {
  assert.match(dashboard, /Loading business timezone/);
  assert.match(dashboard, /Select a Google location to determine the business timezone/);
  assert.match(dashboard, /validTimeZone/);
  assert.match(dashboard, /status: 'unavailable'/);
  assert.match(dashboard, /Business timezone is unavailable/);
  assert.doesNotMatch(dashboard, /response\.settings\?\.timezone \|\| 'UTC'/);
});

test('GMBOT branding is centralized and loaded by the document and shared brand component', () => {
  assert.match(branding, /displayName: 'GMBOT'/);
  assert.match(branding, /logoPath: '\/gmbot-logo\.png'/);
  assert.match(branding, /faviconPath: '\/gmbot-logo\.png'/);
  assert.doesNotMatch(branding, /gmbot-logo\.jpeg/);
  assert.match(brandComponent, /BRANDING\.logoPath/);
  assert.match(brandComponent, /BRANDING\.displayName/);
  assert.doesNotMatch(brandComponent, /brand-name/);
  assert.match(authPage, /BRANDING\.displayName/);
  assert.match(indexHtml, /<title>GMBOT<\/title>/);
  assert.match(indexHtml, /type="image\/png" href="\/gmbot-logo\.png"/);
  assert.ok(favicon.length > 0);
  const logo = new URL('../public/gmbot-logo.png', import.meta.url);
  assert.equal(existsSync(logo), true);
  assert.ok(statSync(logo).size > 0);
});

test('shared UI refresh provides one responsive shell and reusable visual tokens', () => {
  assert.match(indexCss, /--shadow-card/);
  assert.match(indexCss, /--purple: #635bdb/);
  assert.match(appCss, /\.sidebar \{[\s\S]*width: 256px/);
  assert.match(appCss, /\.brand-mark \{[\s\S]*width: 178px[\s\S]*height: 89px/);
  assert.match(appCss, /\.connection-selector \{/);
  assert.match(appCss, /\.notification-popover \{/);
  assert.match(appCss, /@media \(max-width: 480px\)/);
  assert.match(appCss, /@media \(prefers-reduced-motion: reduce\)/);
});
