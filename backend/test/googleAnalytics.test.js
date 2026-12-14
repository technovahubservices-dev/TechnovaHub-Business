import assert from 'node:assert/strict';
import test from 'node:test';
import Business from '../models/Business.js';
import { analyticsCoverage, createGoogleAnalyticsController, normalizeSeries, validateAnalyticsDates } from '../controllers/googleAnalyticsController.js';
import { google } from 'googleapis';
import { googlePerformanceClient, validatePerformanceResponse } from '../services/googlePerformanceClient.js';

const res = () => ({ statusCode: 200, status(n) { this.statusCode = n; return this; }, json(data) { this.data = data; return this; } });
test('performance client uses documented v1 resource paths and snake_case date query fields', async (t) => {
  const transport = Object.getPrototypeOf(new google.auth.OAuth2().transporter);
  const request = t.mock.method(transport, 'request', async (options) => ({ data: options.url.includes('searchkeywords') ? { searchKeywordsCounts: [] } : options.url.includes('getDailyMetrics') ? { timeSeries: { datedValues: [] } } : { multiDailyMetricTimeSeries: [] } }));
  await googlePerformanceClient.multi('token', 'locations/456', ['WEBSITE_CLICKS'], '2026-10-27', '2026-11-25');
  await googlePerformanceClient.multi('token', 'locations/456', ['WEBSITE_CLICKS', 'CALL_CLICKS'], '2026-10-27', '2026-11-25');
  await googlePerformanceClient.keywords('token', 'locations/456', '2026-10-01', '2026-11-01', { pageSize: 25 });
  const calls = request.mock.calls.map(({ arguments: [options] }) => options);
  assert.equal(calls[0].url, 'https://businessprofileperformance.googleapis.com/v1/locations/456:fetchMultiDailyMetricsTimeSeries');
  assert.equal(calls[0].params['dailyRange.start_date.year'], 2026);
  assert.equal(calls[0].params['dailyRange.end_date.month'], 11);
  assert.deepEqual(calls[1].params.dailyMetrics, ['WEBSITE_CLICKS', 'CALL_CLICKS']);
  assert.equal(calls[2].url, 'https://businessprofileperformance.googleapis.com/v1/locations/456/searchkeywords/impressions/monthly');
  assert.equal(calls[2].params['monthlyRange.start_month.month'], 10);
});
test('analytics controller validates tenant, dates, metrics and normalizes Google values', async (t) => {
  t.mock.method(Business, 'exists', async () => true);
  const calls = [];
  const client = { multi: async (...args) => { calls.push(args); return { multiDailyMetricTimeSeries: [{ dailyMetricTimeSeries: args[2].map((dailyMetric) => ({ dailyMetric, timeSeries: { datedValues: [{ date: { year: 2026, month: 1, day: 2 }, value: { value: '4' } }] } })) }] }; }, series: async () => ({ timeSeries: { datedValues: [{ date: { year: 2026, month: 1, day: 2 }, value: { value: '3' } }] } }), keywords: async () => ({ searchKeywordsCounts: [{ searchKeyword: 'cafe', insightsValue: { value: '12' } }, { searchKeyword: 'hidden', insightsValue: { threshold: '5' } }], nextPageToken: 'next' }) };
  const connection = { withAccessToken: async (_user, fn) => ({ data: await fn('token') }) };
  const pipelines = [];
  const operationModel = { aggregate: async (pipeline) => { pipelines.push(pipeline); return [{ _id: 'PUBLISHED', count: 2 }, { _id: 'QUEUED', count: 1 }]; } };
  const { overview, timeseries, keywords } = createGoogleAnalyticsController(connection, client, operationModel);
  const base = { query: { businessId: '507f1f77bcf86cd799439011', connectionId: 'connection-1', accountId: '123', locationId: '456', startDate: '2026-01-01', endDate: '2026-01-03' }, user: { _id: 'user' }, tenant: { businessId: '507f1f77bcf86cd799439011' } };
  let out = res(); await overview(base, out); assert.equal(out.data.series[0].values[0].value, 4); assert.equal(calls.length, 1); assert.equal(calls[0][2].includes('WEBSITE_CLICKS'), true); assert.equal(out.data.postOperations.published, 2); assert.equal(out.data.postOperations.scheduled, 1); assert.equal(out.data.postOperations.failed, 0); assert.equal(String(pipelines[0][0].$match.workspace), base.tenant.businessId); assert.equal(String(pipelines[0][0].$match.googleConnection), 'connection-1');
  out = res(); await timeseries({ ...base, query: { ...base.query, metric: 'UNKNOWN' } }, out); assert.equal(out.statusCode, 400);
  out = res(); await timeseries({ ...base, query: { ...base.query, metric: 'CALL_CLICKS' } }, out); assert.equal(out.data.series[0].values[0].value, 3);
  out = res(); await keywords({ ...base, query: { ...base.query, pageSize: '10' } }, out); assert.equal(out.data.keywords[1].threshold, '5'); assert.equal(out.data.nextPageToken, 'next');
  out = res(); await overview({ ...base, query: { ...base.query, endDate: '2999-01-01' } }, out); assert.equal(out.statusCode, 400);
  t.mock.method(Business, 'exists', async () => false); out = res(); await overview(base, out); assert.equal(out.statusCode, 409);
});

test('analytics normalizes direct, nested, omitted and malformed Google values safely', () => {
  const date = { year: 2026, month: 12, day: 5 };
  const values = normalizeSeries({ timeSeries: { datedValues: [
    { date, value: '7' },
    { date: { year: 2026, month: 12, day: 6 }, value: 7 },
    { date: { year: 2026, month: 12, day: 7 }, value: { value: '7' } },
    { date: { year: 2026, month: 12, day: 8 } },
    { date: { year: 2026, month: 12, day: 9 }, value: 'not-a-number' },
  ] } }, 'WEBSITE_CLICKS')[0].values;
  assert.deepEqual(values.map(({ value }) => value), [7, 7, 7, 0, null]);
  assert.deepEqual(normalizeSeries({ timeSeries: { datedValues: [] } }, 'WEBSITE_CLICKS'), [{ metric: 'WEBSITE_CLICKS', values: [] }]);
});

test('analytics deduplicates metric/date points and reports missing calendar days', () => {
  const series = normalizeSeries({ multiDailyMetricTimeSeries: [{ dailyMetric: 'WEBSITE_CLICKS', timeSeries: { datedValues: [
    { date: { year: 2026, month: 1, day: 2 }, value: { value: '2' } },
    { date: { year: 2026, month: 1, day: 2 }, value: { value: '9' } },
  ] } }, { dailyMetric: 'WEBSITE_CLICKS', timeSeries: { datedValues: [{ date: { year: 2026, month: 1, day: 1 }, value: { value: '0' } }] } }] });
  assert.deepEqual(series[0].values.map((value) => [value.date, value.value]), [['2026-01-01', 0], ['2026-01-02', 9]]);
  assert.deepEqual(analyticsCoverage(series, { startDate: '2026-01-01', endDate: '2026-01-03' }), {
    expectedDays: 3,
    metrics: [{ metric: 'WEBSITE_CLICKS', expectedDays: 3, observedDays: 2, missingDates: ['2026-01-03'], complete: false }],
    complete: false,
  });
});

test('analytics date validation uses the selected business timezone at a UTC midnight boundary', () => {
  const now = new Date('2026-01-01T19:00:00.000Z');
  assert.deepEqual(validateAnalyticsDates({ startDate: '2026-01-02', endDate: '2026-01-02' }, 'Asia/Kolkata', now), { startDate: '2026-01-02', endDate: '2026-01-02' });
  assert.equal(validateAnalyticsDates({ startDate: '2026-01-02', endDate: '2026-01-03' }, 'Asia/Kolkata', now), null);
  assert.deepEqual(validateAnalyticsDates({ startDate: '2026-01-01', endDate: '2026-01-01' }, 'UTC', now), { startDate: '2026-01-01', endDate: '2026-01-01' });
});

test('performance response validation distinguishes explicit empty data from malformed data', () => {
  assert.deepEqual(validatePerformanceResponse({ multiDailyMetricTimeSeries: [] }, 'multi'), { multiDailyMetricTimeSeries: [] });
  assert.deepEqual(validatePerformanceResponse({ timeSeries: { datedValues: [] } }, 'series'), { timeSeries: { datedValues: [] } });
  assert.deepEqual(validatePerformanceResponse({ searchKeywordsCounts: [] }, 'keywords'), { searchKeywordsCounts: [] });
  assert.deepEqual(validatePerformanceResponse({}, 'keywords'), { searchKeywordsCounts: [] });
  assert.deepEqual(validatePerformanceResponse({ nextPageToken: 'next' }, 'keywords'), { nextPageToken: 'next', searchKeywordsCounts: [] });
  assert.throws(() => validatePerformanceResponse({}, 'multi'), (error) => error.code === 'analytics_unexpected_response');
  assert.throws(() => validatePerformanceResponse({ reviews: [] }, 'keywords'), (error) => error.code === 'analytics_unexpected_response');
  assert.throws(() => validatePerformanceResponse({ searchKeywordsCounts: null }, 'keywords'), (error) => error.code === 'analytics_unexpected_response');
  assert.throws(() => validatePerformanceResponse({ nextPageToken: 7 }, 'keywords'), (error) => error.code === 'analytics_unexpected_response');
  assert.throws(() => validatePerformanceResponse({ searchKeywordsCounts: [{ insightsValue: { value: '1', threshold: '2' } }] }, 'keywords'), (error) => error.code === 'analytics_unexpected_response');
});

test('keyword client accepts Google omitted repeated field as an explicit empty page', async (t) => {
  const transport = Object.getPrototypeOf(new google.auth.OAuth2().transporter);
  t.mock.method(transport, 'request', async () => ({ data: {} }));
  assert.deepEqual(await googlePerformanceClient.keywords('token', 'locations/456', '2026-10-01', '2026-11-01', { pageSize: 25 }), { searchKeywordsCounts: [] });
});

test('analytics rejects malformed successful performance responses while allowing explicit empty pages', async () => {
  const connection = { withAccessToken: async (_user, fn) => { try { return { data: await fn('token') }; } catch (providerError) { return { providerError }; } } };
  const { overview } = createGoogleAnalyticsController(connection, { multi: async () => ({}) }, { aggregate: async () => [] });
  const response = res();
  await overview({ query: { businessId: '507f1f77bcf86cd799439011', connectionId: 'connection-1', accountId: '123', locationId: '456', startDate: '2026-01-01', endDate: '2026-01-03' }, user: { _id: 'user' }, tenant: { businessId: '507f1f77bcf86cd799439011' } }, response);
  assert.equal(response.statusCode, 502);
  assert.equal(response.data.code, 'analytics_unexpected_response');
  const valid = createGoogleAnalyticsController(connection, { multi: async () => ({ multiDailyMetricTimeSeries: [] }) }, { aggregate: async () => [] });
  const emptyResponse = res();
  await valid.overview({ query: { businessId: '507f1f77bcf86cd799439011', connectionId: 'connection-1', accountId: '123', locationId: '456', startDate: '2026-01-01', endDate: '2026-01-03' }, user: { _id: 'user' }, tenant: { businessId: '507f1f77bcf86cd799439011' } }, emptyResponse);
  assert.equal(emptyResponse.statusCode, 200);
  assert.equal(emptyResponse.data.coverage.complete, null);
});

test('analytics overview batches supported metrics and preserves supported data when Google rejects one metric', async () => {
  const startDate = '2026-01-01';
  const endDate = '2026-01-03';
  let requests = 0;
  const client = { multi: async (_token, _location, metrics) => {
    requests += 1;
    if (metrics.length > 1) throw Object.assign(new Error('one metric unavailable'), { response: { status: 400 } });
    if (metrics[0] === 'BUSINESS_BOOKINGS') throw Object.assign(new Error('metric unsupported'), { response: { status: 400 } });
    return { multiDailyMetricTimeSeries: [{ dailyMetricTimeSeries: [{ dailyMetric: metrics[0], timeSeries: { datedValues: [{ date: { year: 2026, month: 1, day: 2 }, value: { value: '2' } }] } }] }] };
  } };
  const connection = { withAccessToken: async (_user, fn) => ({ data: await fn('token') }) };
  const operationModel = { aggregate: async () => [] };
  const { overview } = createGoogleAnalyticsController(connection, client, operationModel);
  const response = res();
  await overview({ query: { businessId: '507f1f77bcf86cd799439011', connectionId: 'connection-1', accountId: '123', locationId: '456', startDate, endDate }, user: { _id: 'user' }, tenant: { businessId: '507f1f77bcf86cd799439011' } }, response);
  assert.equal(response.statusCode, 200);
  assert.equal(requests, 1 + 10);
  assert.equal(response.data.availableMetrics.includes('WEBSITE_CLICKS'), true);
  assert.equal(response.data.availableMetrics.includes('BUSINESS_BOOKINGS'), false);
  assert.equal(response.data.postOperations.published, 0);
});

test('analytics returns a safe reconnect message for a missing Google permission', async () => {
  const providerError = Object.assign(new Error('private provider message'), { response: { status: 403, data: { error: { details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }] } } } });
  const connection = { withAccessToken: async () => ({ providerError }) };
  const { overview } = createGoogleAnalyticsController(connection, { multi: async () => ({}) }, { aggregate: async () => [] });
  const response = res();
  await overview({ query: { businessId: '507f1f77bcf86cd799439011', connectionId: 'connection-1', accountId: '123', locationId: '456', startDate: '2026-01-01', endDate: '2026-01-03' }, user: { _id: 'user' }, tenant: { businessId: '507f1f77bcf86cd799439011' } }, response);
  assert.equal(response.statusCode, 403);
  assert.equal(response.data.code, 'analytics_permission_required');
  assert.match(response.data.error, /Reconnect Google/);
  assert.doesNotMatch(JSON.stringify(response.data), /private provider message/);
});
