import assert from 'node:assert/strict';
import test from 'node:test';
import Business from '../models/Business.js';
import { createGoogleAnalyticsController } from '../controllers/googleAnalyticsController.js';
import { google } from 'googleapis';
import { googlePerformanceClient } from '../services/googlePerformanceClient.js';

const res = () => ({ statusCode: 200, status(n) { this.statusCode = n; return this; }, json(data) { this.data = data; return this; } });
test('performance client uses documented v1 resource paths and snake_case date query fields', async (t) => {
  const transport = Object.getPrototypeOf(new google.auth.OAuth2().transporter);
  const request = t.mock.method(transport, 'request', async (options) => ({ data: { ok: true, options } }));
  await googlePerformanceClient.multi('token', 'locations/456', ['WEBSITE_CLICKS'], '2026-10-27', '2026-11-25');
  await googlePerformanceClient.keywords('token', 'locations/456', '2026-10-01', '2026-11-01', { pageSize: 25 });
  const calls = request.mock.calls.map(({ arguments: [options] }) => options);
  assert.equal(calls[0].url, 'https://businessprofileperformance.googleapis.com/v1/locations/456:fetchMultiDailyMetricsTimeSeries');
  assert.equal(calls[0].params['dailyRange.start_date.year'], 2026);
  assert.equal(calls[0].params['dailyRange.end_date.month'], 11);
  assert.equal(calls[1].url, 'https://businessprofileperformance.googleapis.com/v1/locations/456/searchkeywords/impressions/monthly');
  assert.equal(calls[1].params['monthlyRange.start_month.month'], 10);
});
test('analytics controller validates tenant, dates, metrics and normalizes Google values', async (t) => {
  t.mock.method(Business, 'exists', async () => true);
  const calls = [];
  const client = { multi: async (...args) => { calls.push(args); return { multiDailyMetricTimeSeries: [{ dailyMetricTimeSeries: [{ dailyMetric: args[2][0], timeSeries: { datedValues: [{ date: { year: 2026, month: 1, day: 2 }, value: { value: '4' } }] } }] }] }; }, series: async () => ({ timeSeries: { datedValues: [{ date: { year: 2026, month: 1, day: 2 }, value: { value: '3' } }] } }), keywords: async () => ({ searchKeywordsCounts: [{ searchKeyword: 'cafe', insightsValue: { value: '12' } }, { searchKeyword: 'hidden', insightsValue: { threshold: '5' } }], nextPageToken: 'next' }) };
  const connection = { withAccessToken: async (_user, fn) => ({ data: await fn('token') }) };
  const { overview, timeseries, keywords } = createGoogleAnalyticsController(connection, client);
  const base = { query: { businessId: '507f1f77bcf86cd799439011', accountId: '123', locationId: '456', startDate: '2026-01-01', endDate: '2026-01-03' }, user: { _id: 'user' }, tenant: { businessId: '507f1f77bcf86cd799439011' } };
  let out = res(); await overview(base, out); assert.equal(out.data.series[0].values[0].value, '4'); assert.equal(calls[0][2].includes('WEBSITE_CLICKS'), true);
  out = res(); await timeseries({ ...base, query: { ...base.query, metric: 'UNKNOWN' } }, out); assert.equal(out.statusCode, 400);
  out = res(); await timeseries({ ...base, query: { ...base.query, metric: 'CALL_CLICKS' } }, out); assert.equal(out.data.series[0].values[0].value, '3');
  out = res(); await keywords({ ...base, query: { ...base.query, pageSize: '10' } }, out); assert.equal(out.data.keywords[1].threshold, '5'); assert.equal(out.data.nextPageToken, 'next');
  out = res(); await overview({ ...base, query: { ...base.query, endDate: '2999-01-01' } }, out); assert.equal(out.statusCode, 400);
  t.mock.method(Business, 'exists', async () => false); out = res(); await overview(base, out); assert.equal(out.statusCode, 409);
});
