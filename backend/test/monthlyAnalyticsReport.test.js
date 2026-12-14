import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMonthlyReportPdf,
  createMonthlyAnalyticsReportService,
  fetchMonthlyKeywords,
  MAX_KEYWORD_PAGES,
  normalizeRecipientEmail,
  resendIdempotencyKey,
  previousCompletedMonth,
  previousReportMonth,
  reportPeriod,
  sendReportEmail,
} from '../services/monthlyAnalyticsReportService.js';
import { enqueuePreviousMonthReports } from '../services/monthlyReportScheduler.js';

const target = { workspaceId: '507f1f77bcf86cd799439011', connectionId: '507f1f77bcf86cd799439012', accountId: '123', locationId: '456' };

function pdfText(buffer) {
  return [...buffer.toString('latin1').matchAll(/<([0-9a-f]+)>/gi)]
    .map(([, hex]) => Buffer.from(hex, 'hex').toString('latin1')).join('');
}

function pdfPageCount(buffer) {
  const match = buffer.toString('latin1').match(/\/Count (\d+)/);
  return match ? Number(match[1]) : 0;
}

test('monthly reporting uses the previous completed month in Asia/Kolkata', () => {
  assert.equal(previousCompletedMonth('Asia/Kolkata', new Date('2026-01-01T00:30:00.000Z')), '2025-12');
  assert.equal(previousCompletedMonth('Asia/Kolkata', new Date('2026-03-31T23:59:00.000Z')), '2026-03');
  assert.deepEqual(reportPeriod('2028-02', 'Asia/Kolkata', new Date('2028-03-01T00:01:00.000Z')), {
    month: '2028-02', timezone: 'Asia/Kolkata', startDate: '2028-02-01', endDate: '2028-02-29',
  });
  assert.throws(() => reportPeriod('2028-03', 'Asia/Kolkata', new Date('2028-03-01T00:01:00.000Z')), (error) => error.code === 'incomplete_report_month');
  assert.equal(previousReportMonth('2026-01'), '2025-12');
  assert.equal(previousReportMonth('2026-11'), '2026-10');
  assert.equal(previousReportMonth('2026-03'), '2026-02');
});

test('previous report month arithmetic is timezone-independent across DST and year boundaries', () => {
  for (const timezone of ['Asia/Kolkata', 'America/Los_Angeles', 'Europe/London']) {
    assert.equal(previousReportMonth('2026-01'), '2025-12', timezone);
    assert.equal(previousReportMonth('2026-11'), '2026-10', timezone);
  }
  assert.equal(previousCompletedMonth('America/Los_Angeles', new Date('2026-11-01T07:30:00.000Z')), '2026-10');
  assert.equal(previousCompletedMonth('Europe/London', new Date('2026-11-01T00:30:00.000Z')), '2026-10');
  assert.equal(previousCompletedMonth('Europe/London', new Date('2026-10-25T00:30:00.000Z')), '2026-09');
});

test('recipient validation is normalized and fail-closed', () => {
  assert.equal(normalizeRecipientEmail('  Reports@Example.COM '), 'reports@example.com');
  assert.equal(normalizeRecipientEmail('not-an-email'), '');
  assert.equal(normalizeRecipientEmail(''), '');
});

test('Resend email sends a PDF with idempotency and never returns provider content', async () => {
  let request;
  const result = await sendReportEmail({
    config: { apiKey: 'secret-test-key', fromEmail: 'reports@example.com', fromName: 'TechnovaHub' },
    recipientEmail: 'owner@example.com', businessName: 'Demo Business', locationName: 'Main',
    report: { month: '2026-11' }, pdf: Buffer.from('%PDF-demo'), idempotencyKey: 'monthly-report:test',
    fetchImpl: async (...args) => { request = args; return { ok: true, status: 200, json: async () => ({ id: 're_123' }) }; },
  });
  assert.deepEqual(result, { messageId: 're_123' });
  assert.equal(request[0], 'https://api.resend.com/emails');
  assert.equal(request[1].headers.Authorization, 'Bearer secret-test-key');
  assert.equal(request[1].headers['Idempotency-Key'], resendIdempotencyKey('monthly-report:test', request[1].body));
  const body = JSON.parse(request[1].body);
  assert.equal(body.to[0], 'owner@example.com');
  assert.equal(body.attachments[0].filename, 'technovahub-report-2026-11.pdf');
  assert.equal(body.attachments[0].content, Buffer.from('%PDF-demo').toString('base64'));

  let escapedBody;
  await sendReportEmail({ config: { apiKey: 'secret-test-key', fromEmail: 'reports@example.com', fromName: 'TechnovaHub' }, recipientEmail: 'owner@example.com', businessName: '<Demo>', locationName: 'Main & Branch', report: { month: '2026-11' }, pdf: Buffer.from('pdf'), fetchImpl: async (_url, options) => { escapedBody = JSON.parse(options.body); return { ok: true, status: 200, json: async () => ({ id: 're_escaped' }) }; } });
  assert.match(escapedBody.html, /&lt;Demo&gt;/);
  assert.match(escapedBody.html, /Main &amp; Branch/);
});

test('Resend reuses a key for an identical payload but separates changed report content', async () => {
  const keys = [];
  const fetchImpl = async (_url, options) => { keys.push(options.headers['Idempotency-Key']); return { ok: true, status: 200, json: async () => ({ id: `re_${keys.length}` }) }; };
  const input = { config: { apiKey: 'x', fromEmail: 'reports@example.com', fromName: 'TechnovaHub' }, recipientEmail: 'owner@example.com', businessName: 'Demo', locationName: 'Main', report: { month: '2026-11' }, idempotencyKey: 'monthly-report:operation-1', fetchImpl };
  await sendReportEmail({ ...input, pdf: Buffer.from('same') });
  await sendReportEmail({ ...input, pdf: Buffer.from('same') });
  await sendReportEmail({ ...input, pdf: Buffer.from('changed') });
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[1], keys[2]);
});

test('Resend rate limits are retryable and missing configuration is permanent', async () => {
  await assert.rejects(() => sendReportEmail({ config: { apiKey: 'x', fromEmail: 'reports@example.com', fromName: 'TechnovaHub' }, recipientEmail: 'owner@example.com', report: { month: '2026-11' }, pdf: Buffer.from('pdf'), fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({ message: 'slow down' }) }) }), (error) => error.code === 'resend_rate_limited' && error.retryable === true);
  await assert.rejects(() => sendReportEmail({ config: null, recipientEmail: 'owner@example.com', report: { month: '2026-11' }, pdf: Buffer.from('pdf'), fetchImpl: async () => ({}) }), (error) => error.code === 'resend_not_configured' && error.retryable === false);
});

test('Resend idempotency conflicts are surfaced as permanent delivery errors', async () => {
  await assert.rejects(() => sendReportEmail({ config: { apiKey: 'x', fromEmail: 'reports@example.com', fromName: 'TechnovaHub' }, recipientEmail: 'owner@example.com', report: { month: '2026-11' }, pdf: Buffer.from('pdf'), idempotencyKey: 'monthly-report:conflict', fetchImpl: async () => ({ ok: false, status: 409, json: async () => ({ message: 'idempotency conflict' }) }) }), (error) => error.code === 'resend_rejected' && error.status === 409 && error.retryable === false);
});

test('Resend transport failures are marked uncertain for idempotent recovery', async () => {
  await assert.rejects(() => sendReportEmail({ config: { apiKey: 'x', fromEmail: 'reports@example.com', fromName: 'TechnovaHub' }, recipientEmail: 'owner@example.com', report: { month: '2026-11' }, pdf: Buffer.from('pdf'), idempotencyKey: 'monthly-report:transport', fetchImpl: async () => { throw new Error('socket closed'); } }), (error) => error.code === 'resend_transport_error' && error.retryable === true);
});

test('monthly PDF includes honest unavailable values, coverage and stored activity', async () => {
  const pdf = await buildMonthlyReportPdf({
    businessName: 'Demo Business', locationName: 'Main',
    report: {
      month: '2026-11', coverageStart: '2026-11-01', coverageEnd: '2026-11-30', timezone: 'Asia/Kolkata',
      metrics: { impressions: null, websiteClicks: 4 }, performanceSeries: [], performanceCoverage: { complete: false },
      keywords: [{ keyword: 'demo', value: null, threshold: '10' }], postOperations: { published: 2, failed: 1, scheduled: 0 },
    },
  });
  assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
  assert.ok(pdf.length > 500);
});

test('monthly PDF keeps sections on deliberate pages with aligned cards and complete pagination', async () => {
  const keywords = Array.from({ length: 45 }, (_, index) => ({ keyword: `keyword-${index + 1}`, value: index % 2 ? null : index + 1, threshold: index % 2 ? '15' : null }));
  const pdf = await buildMonthlyReportPdf({
    businessName: 'Technovahub', locationName: 'Lawspet Main Road',
    report: {
      month: '2026-11', coverageStart: '2026-11-01', coverageEnd: '2026-11-30', timezone: 'Asia/Kolkata',
      metrics: { impressions: 1200, mapsImpressions: 900, websiteClicks: 42, calls: 0, directionRequests: null, messagingClicks: 7, newReviews: 3, newEnquiries: 2 },
      metricStatus: { directionRequests: 'UNAVAILABLE' },
      performanceSeries: [{ metric: 'BUSINESS_IMPRESSIONS_DESKTOP_SEARCH', values: [{ date: '2026-11-01', value: 10 }, { date: '2026-11-02', value: 12 }] }, { metric: 'BUSINESS_IMPRESSIONS_DESKTOP_MAPS', values: [{ date: '2026-11-01', value: 8 }] }],
      performanceCoverage: { complete: false }, dataSource: { googleKeywords: 'PARTIAL' },
      unavailableReasons: { googleKeywords: 'Keyword coverage is incomplete.' }, postOperations: { published: 4, failed: 1, scheduled: 2 },
    }, keywords, generatedAt: new Date('2026-12-14T00:00:00.000Z'),
  });
  const text = pdfText(pdf);
  assert.equal(pdfPageCount(pdf), 5);
  assert.match(text, /Technovahub/);
  assert.match(text, /Daily Search and Maps performance/);
  assert.match(text, /Search impressionsMaps impressions/);
  assert.match(text, /keyword-1/);
  assert.match(text, /keyword-45/);
  assert.match(text, /Keyword coverage incomplete/);
  assert.match(text, /Google Posts activity/);
  assert.match(text, /Page 5 of 5/);
  assert.doesNotMatch(text, /Page 6 of/);
});

test('monthly PDF includes every retrieved keyword beyond the old 40-row limit', async () => {
  const keywords = Array.from({ length: 45 }, (_, index) => ({ keyword: `keyword-${index + 1}`, value: index + 1, threshold: null }));
  const pdf = await buildMonthlyReportPdf({
    report: { month: '2026-11', coverageStart: '2026-11-01', coverageEnd: '2026-11-30', timezone: 'Asia/Kolkata', metrics: {}, performanceSeries: [], dataSource: { googleKeywords: 'AVAILABLE' }, unavailableReasons: {} },
    keywords,
  });
  const text = pdfText(pdf);
  assert.match(text, /keyword-1/);
  assert.match(text, /keyword-45/);
});

test('monthly PDF preserves provider keyword provenance and reports sparse daily coverage honestly', async () => {
  const pdf = await buildMonthlyReportPdf({
    report: {
      month: '2026-11', coverageStart: '2026-11-01', coverageEnd: '2026-11-30', timezone: 'Asia/Kolkata',
      metrics: { impressions: 43, mapsImpressions: 7, websiteClicks: 2, calls: 0, directionRequests: null, messagingClicks: null },
      performanceSeries: [
        { metric: 'BUSINESS_IMPRESSIONS_DESKTOP_SEARCH', values: [{ date: '2026-11-01', value: 43 }, { date: '2026-11-15', value: 0 }] },
        { metric: 'BUSINESS_IMPRESSIONS_DESKTOP_MAPS', values: [{ date: '2026-11-01', value: 7 }] },
      ],
      performanceCoverage: { complete: false },
      dataSource: { googleKeywords: 'AVAILABLE' },
      keywords: [{ keyword: 'technovahub', value: '43', threshold: null }, { keyword: 'long tail term', value: null, threshold: '15' }],
      previousComparison: { impressions: { previous: 40, current: 43, change: 3 } },
    },
  });
  const text = pdfText(pdf);
  assert.match(text, /technovahub/);
  assert.match(text, /long tail term/);
  assert.doesNotMatch(text, /keyword-1/);
  assert.match(text, /Daily metric coverage: Incomplete; missing days remain unavailable\./);
  assert.doesNotMatch(text, /unavailable\.\./);
  assert.match(text, /1 numeric metric\./);
  assert.doesNotMatch(text, /1 numeric metrics/);
});

test('monthly report never substitutes fixture-looking keywords for provider data', async () => {
  let saved;
  const chain = (value) => ({ lean: async () => value, select: () => chain(value) });
  const service = createMonthlyAnalyticsReportService({
    settingsModel: { findOne: () => chain({ enabled: true, timezone: 'Asia/Kolkata' }) },
    linkModel: { findOne: () => chain({ linkedBy: 'owner', displayName: 'Technovahub', address: {} }) },
    reportModel: {
      findOne: () => chain(null),
      findOneAndUpdate: (_filter, update) => ({ lean: async () => { saved = { _id: 'report-1', ...(update.$set ?? {}) }; return saved; } }),
      updateOne: async () => ({ acknowledged: true }),
    },
    reviewModel: { countDocuments: async () => 0 },
    enquiryModel: { countDocuments: async () => 0 },
    operationModel: { aggregate: async () => [] },
    businessModel: { findById: () => ({ select: () => chain({ businessName: 'Technovahub' }) }) },
    connectionService: { withAccessToken: async (_user, callback) => ({ data: await callback('test-token') }) },
    performanceClient: {
      multi: async () => ({ multiDailyMetricTimeSeries: [{ dailyMetric: 'BUSINESS_IMPRESSIONS_DESKTOP_SEARCH', timeSeries: { datedValues: [{ date: { year: 2026, month: 11, day: 1 }, value: 43 }] } }] }),
      keywords: async () => ({ searchKeywordsCounts: [{ searchKeyword: 'real provider term', insightsValue: { value: '43' } }] }),
    },
  });
  const result = await service.generateReport({ ...target, userId: 'owner', month: '2026-11', now: new Date('2026-12-02T00:00:00Z') });
  assert.equal(result.status, 'GENERATED');
  assert.deepEqual(saved.keywords, [{ keyword: 'real provider term', value: '43', threshold: null }]);
  assert.doesNotMatch(JSON.stringify(saved.keywords), /keyword-\d+/);
});

test('monthly keyword pagination follows every page until the provider completes', async () => {
  const calls = [];
  const result = await fetchMonthlyKeywords('token', 'locations/456', { startDate: '2026-11-01', endDate: '2026-11-30' }, {
    keywords: async (_token, _location, _start, _end, page) => {
      calls.push(page);
      return page.pageToken === undefined
        ? { searchKeywordsCounts: [{ searchKeyword: 'first', insightsValue: { value: '43' } }], nextPageToken: 'page-2' }
        : { searchKeywordsCounts: [{ searchKeyword: 'second', insightsValue: { threshold: '15' } }] };
    },
  });
  assert.deepEqual(calls.map((page) => page.pageToken), [undefined, 'page-2']);
  assert.deepEqual(result.keywords, [
    { keyword: 'first', value: '43', threshold: null },
    { keyword: 'second', value: null, threshold: '15' },
  ]);
  assert.deepEqual(result.coverage, { complete: true, pagesFetched: 2, reasonCode: null, hasNextPage: false });
});

test('monthly keyword pagination marks coverage incomplete when the 100-page safety limit leaves a token', async () => {
  let calls = 0;
  const result = await fetchMonthlyKeywords('token', 'locations/456', { startDate: '2026-11-01', endDate: '2026-11-30' }, {
    keywords: async () => {
      calls += 1;
      return { searchKeywordsCounts: [{ searchKeyword: `keyword-${calls}`, insightsValue: { threshold: '15' } }], nextPageToken: `next-${calls + 1}` };
    },
  });
  assert.equal(calls, MAX_KEYWORD_PAGES);
  assert.equal(result.keywords.length, MAX_KEYWORD_PAGES);
  assert.deepEqual(result.coverage, { complete: false, pagesFetched: MAX_KEYWORD_PAGES, reasonCode: 'keyword_page_limit', hasNextPage: true });

  const pdf = await buildMonthlyReportPdf({
    report: { month: '2026-11', coverageStart: '2026-11-01', coverageEnd: '2026-11-30', timezone: 'Asia/Kolkata', metrics: {}, performanceSeries: [], dataSource: { googleKeywords: 'PARTIAL' }, unavailableReasons: { googleKeywords: 'Keyword coverage is incomplete because the pagination safety limit was reached.' } },
    keywords: result.keywords,
  });
  assert.match(pdfText(pdf), /Keyword coverage incomplete/);
});

test('monthly keyword pagination reports complete coverage when no next page token remains', async () => {
  const result = await fetchMonthlyKeywords('token', 'locations/456', { startDate: '2026-11-01', endDate: '2026-11-30' }, {
    keywords: async () => ({ searchKeywordsCounts: [{ searchKeyword: 'complete', insightsValue: { value: '1' } }] }),
  });
  assert.deepEqual(result.coverage, { complete: true, pagesFetched: 1, reasonCode: null, hasNextPage: false });
});

test('monthly report service fetches metrics, keywords, stores a PDF and sends once', async () => {
  let reportState = null; let sentRequest;
  const settingsModel = { findOne: () => ({ lean: async () => ({ enabled: true, recipientEmail: 'owner@example.com', timezone: 'Asia/Kolkata' }) }) };
  const linkModel = { findOne: () => ({ lean: async () => ({ linkedBy: 'u1', displayName: 'Main', address: { locality: 'Puducherry' } }) }) };
  const reportModel = {
    findOne: () => ({ lean: async () => null }),
    findOneAndUpdate: (_filter, update) => ({ lean: async () => { reportState = { ...(reportState ?? { _id: 'r1' }), ...(update.$set ?? {}) }; return reportState; } }),
    updateOne: async (_filter, update) => { reportState = { ...reportState, ...(update.$set ?? {}) }; return { matchedCount: 1 }; },
  };
  const modelWithCount = (value) => ({ countDocuments: async () => value });
  const service = createMonthlyAnalyticsReportService({
    reportModel, settingsModel, linkModel, reviewModel: modelWithCount(3), enquiryModel: modelWithCount(1),
    operationModel: { aggregate: async () => [{ _id: 'PUBLISHED', count: 2 }] },
    businessModel: { findById: () => ({ select: () => ({ lean: async () => ({ businessName: 'Demo Business' }) }) }) },
    connectionService: { withAccessToken: async (_user, callback) => ({ data: await callback('token') }) },
    performanceClient: {
      multi: async () => ({ multiDailyMetricTimeSeries: ['BUSINESS_IMPRESSIONS_DESKTOP_SEARCH', 'BUSINESS_IMPRESSIONS_MOBILE_SEARCH', 'BUSINESS_IMPRESSIONS_DESKTOP_MAPS', 'BUSINESS_IMPRESSIONS_MOBILE_MAPS', 'WEBSITE_CLICKS', 'CALL_CLICKS', 'BUSINESS_DIRECTION_REQUESTS', 'MESSAGING_CLICKS'].map((dailyMetric, index) => ({ dailyMetric, timeSeries: { datedValues: [{ date: { year: 2026, month: 11, day: 1 }, value: index + 1 }] } })) }),
      keywords: async () => ({ searchKeywordsCounts: [{ searchKeyword: 'demo', insightsValue: { threshold: '10' } }] }),
    },
    fetchImpl: async (_url, options) => { sentRequest = options; return { ok: true, status: 200, json: async () => ({ id: 're_456' }) }; },
    resendConfig: { apiKey: 'test-key', fromEmail: 'reports@example.com', fromName: 'TechnovaHub' },
  });
  const result = await service.generateAndDeliver({ ...target, userId: 'u1', month: '2026-11', now: new Date('2026-12-02T01:00:00Z') });
  assert.equal(result.status, 'SENT');
  assert.equal(reportState.deliveryStatus, 'SENT');
  assert.equal(reportState.metrics.websiteClicks, 5);
  assert.equal(reportState.metrics.impressions, 3);
  assert.equal(reportState.metrics.mapsImpressions, 7);
  assert.equal(reportState.metrics.calls, 6);
  assert.equal(reportState.metrics.directionRequests, 7);
  assert.equal(reportState.metrics.messagingClicks, 8);
  assert.equal(reportState.metrics.newReviews, 3);
  assert.equal(reportState.coverageStart, '2026-11-01');
  assert.equal(reportState.coverageEnd, '2026-11-30');
  assert.equal(reportState.postOperations.published, 2);
  assert.equal(reportState.keywords[0].threshold, '10');
  assert.ok(reportState.pdfData?.length > 500);
  assert.equal(JSON.parse(sentRequest.body).attachments.length, 1);
});

test('monthly delivery does not call Resend again after a confirmed prior send', async () => {
  let providerCalls = 0;
  const service = createMonthlyAnalyticsReportService({
    settingsModel: { findOne: () => ({ lean: async () => ({ enabled: true, recipientEmail: 'owner@example.com', timezone: 'Asia/Kolkata' }) }) },
    reportModel: { findOne: () => ({ lean: async () => ({ _id: 'r-sent', deliveryStatus: 'SENT', resendMessageId: 're_existing' }) }) },
  });
  const result = await service.generateAndDeliver({ workspaceId: 'workspace', accountId: '123', locationId: '456', connectionId: '507f1f77bcf86cd799439013', month: '2026-11', fetchImpl: async () => { providerCalls += 1; } });
  assert.equal(result.status, 'ALREADY_SENT');
  assert.equal(result.reasonCode, 'report_already_sent');
  assert.equal(providerCalls, 0);
});

test('development manual force-send bypasses a prior SENT record with a fresh idempotency key', async () => {
  let reportState = { _id: 'r-force', deliveryStatus: 'SENT', resendMessageId: 're_old' }; let providerCalls = 0; let requestBody;
  const previousForceFlag = process.env.MONTHLY_REPORT_DEV_FORCE_RESEND;
  process.env.MONTHLY_REPORT_DEV_FORCE_RESEND = ' TRUE ';
  const reportModel = {
    findOne: () => ({ lean: async () => ({ ...reportState }) }),
    findOneAndUpdate: (_filter, update) => ({ lean: async () => { reportState = { ...reportState, ...(update.$set || {}) }; return { ...reportState }; } }),
    updateOne: async (_filter, update) => { reportState = { ...reportState, ...(update.$set || {}) }; return { matchedCount: 1 }; },
  };
  const service = createMonthlyAnalyticsReportService({
    settingsModel: { findOne: () => ({ lean: async () => ({ enabled: true, recipientEmail: 'owner@example.com', timezone: 'Asia/Kolkata' }) }) },
    reportModel,
    linkModel: { findOne: () => ({ lean: async () => ({ linkedBy: 'owner', displayName: 'Main' }) }) },
    reviewModel: { countDocuments: async () => 0 }, enquiryModel: { countDocuments: async () => 0 }, operationModel: { aggregate: async () => [] },
    businessModel: { findById: () => ({ select: () => ({ lean: async () => ({ businessName: 'Demo' }) }) }) },
    resendConfig: { apiKey: 'test-key', fromEmail: 'reports@example.com', fromName: 'TechnovaHub' },
    fetchImpl: async (_url, options) => { providerCalls += 1; requestBody = JSON.parse(options.body); return { ok: true, status: 200, json: async () => ({ id: 're_new' }) }; },
  });
  try {
    const result = await service.generateAndDeliver({ ...target, userId: 'owner', month: '2026-11', manualForceSend: true, now: new Date('2026-12-02T00:00:00Z') });
    assert.equal(result.status, 'SENT');
    assert.equal(result.messageId, 're_new');
    assert.equal(providerCalls, 1);
    assert.match(reportState.idempotencyKey, /:manual:[0-9a-f-]{36}$/);
    assert.ok(requestBody.attachments?.length);
  } finally {
    if (previousForceFlag === undefined) delete process.env.MONTHLY_REPORT_DEV_FORCE_RESEND;
    else process.env.MONTHLY_REPORT_DEV_FORCE_RESEND = previousForceFlag;
  }
});

test('monthly delivery validates the recipient before submitting to Resend', async () => {
  let reportState = null; let providerCalls = 0;
  const service = createMonthlyAnalyticsReportService({
    settingsModel: { findOne: () => ({ lean: async () => ({ enabled: true, recipientEmail: '', timezone: 'Asia/Kolkata' }) }) },
    linkModel: { findOne: () => ({ lean: async () => ({ linkedBy: 'owner', displayName: 'Main' }) }) },
    reportModel: {
      findOne: () => ({ lean: async () => null }),
      findOneAndUpdate: (_filter, update) => ({ lean: async () => { reportState = { _id: 'r-missing-recipient', ...(update.$set || {}) }; return reportState; } }),
      updateOne: async (_filter, update) => { reportState = { ...reportState, ...(update.$set || {}) }; return { matchedCount: 1 }; },
    },
    reviewModel: { countDocuments: async () => 0 }, enquiryModel: { countDocuments: async () => 0 }, operationModel: { aggregate: async () => [] },
    businessModel: { findById: () => ({ select: () => ({ lean: async () => ({ businessName: 'Demo' }) }) }) },
    fetchImpl: async () => { providerCalls += 1; return { ok: true, status: 200, json: async () => ({ id: 'unexpected' }) }; },
  });
  const result = await service.generateAndDeliver({ ...target, userId: 'owner', month: '2026-11', now: new Date('2026-12-02T00:00:00Z') });
  assert.equal(result.status, 'SKIPPED');
  assert.equal(result.reasonCode, 'report_recipient_missing');
  assert.equal(reportState.deliveryStatus, 'SKIPPED');
  assert.equal(providerCalls, 0);
});

test('monthly report marks keywords unavailable when token access fails and counts Google createTime', async () => {
  let reportState = null; let reviewFilter;
  const settingsModel = { findOne: () => ({ lean: async () => ({ enabled: true, recipientEmail: 'owner@example.com', timezone: 'America/Los_Angeles' }) }) };
  const linkModel = { findOne: () => ({ lean: async () => ({ linkedBy: 'u1', displayName: 'Main' }) }) };
  const reportModel = {
    findOne: () => ({ lean: async () => null }),
    findOneAndUpdate: (_filter, update) => ({ lean: async () => { reportState = { ...(reportState ?? { _id: 'r2' }), ...(update.$set ?? {}) }; return reportState; } }),
    updateOne: async () => ({ matchedCount: 1 }),
  };
  const reviewModel = { countDocuments: async (filter) => { reviewFilter = filter; return 2; } };
  const service = createMonthlyAnalyticsReportService({
    reportModel, settingsModel, linkModel, reviewModel, enquiryModel: { countDocuments: async () => 0 }, operationModel: { aggregate: async () => [] },
    businessModel: { findById: () => ({ select: () => ({ lean: async () => ({ businessName: 'Demo' }) }) }) },
    connectionService: { withAccessToken: async () => ({ providerError: { response: { status: 401 }, message: 'token expired' } }) },
    resendConfig: { apiKey: 'test-key', fromEmail: 'reports@example.com', fromName: 'TechnovaHub' },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ id: 're_2' }) }),
  });
  const result = await service.generateAndDeliver({ ...target, userId: 'u1', month: '2026-11', now: new Date('2026-12-02T01:00:00Z') });
  assert.equal(result.status, 'SENT');
  assert.equal(reportState.dataSource.googleKeywords, 'UNAVAILABLE');
  assert.ok(reportState.unavailableReasons.googleKeywords);
  assert.equal(reviewFilter.createTime.$gte instanceof Date, true);
  assert.equal('createdAt' in reviewFilter, false);
  assert.equal(reviewFilter.googleConnection, target.connectionId);
});

test('monthly report generation uses the shared keyword-aware service without sending email', async () => {
  let reportState = null; let sent = false;
  const service = createMonthlyAnalyticsReportService({
    settingsModel: { findOne: () => ({ lean: async () => ({ enabled: false, recipientEmail: 'owner@example.com', timezone: 'Asia/Kolkata' }) }) },
    linkModel: { findOne: () => ({ lean: async () => ({ linkedBy: 'u1', displayName: 'Main' }) }) },
    reportModel: { findOne: () => ({ lean: async () => null }), findOneAndUpdate: (_filter, update) => ({ lean: async () => { reportState = { _id: 'r3', ...(update.$set ?? {}) }; return reportState; } }), updateOne: async () => ({ matchedCount: 1 }) },
    reviewModel: { countDocuments: async () => 0 }, enquiryModel: { countDocuments: async () => 0 }, operationModel: { aggregate: async () => [] },
    businessModel: { findById: () => ({ select: () => ({ lean: async () => ({ businessName: 'Demo' }) }) }) },
    connectionService: { withAccessToken: async (_user, callback) => ({ data: await callback('token') }) },
    performanceClient: { multi: async () => ({ multiDailyMetricTimeSeries: [] }), keywords: async () => ({ searchKeywordsCounts: [] }) },
    fetchImpl: async () => { sent = true; return { ok: true, status: 200, json: async () => ({ id: 'unexpected' }) }; },
    resendConfig: { apiKey: 'test-key', fromEmail: 'reports@example.com', fromName: 'TechnovaHub' },
  });
  const result = await service.generateReport({ ...target, userId: 'u1', month: '2026-11', now: new Date('2026-12-01T01:00:00Z') });
  assert.equal(result.status, 'GENERATED');
  assert.equal(reportState.deliveryStatus, 'NOT_REQUESTED');
  assert.equal(sent, false);
});

test('monthly scheduler creates one deterministic previous-month job per enabled linked location', async () => {
  const added = [];
  const queue = { add: async (name, data, options) => { added.push({ name, data, options }); return { id: options.jobId }; } };
  const linkModel = { find: () => ({ select: () => ({ lean: async () => [{ workspace: 'w1', googleConnection: 'c1', accountResource: 'accounts/123', locationResource: 'accounts/123/locations/456' }] }) }) };
  const settingsModel = { findOne: () => ({ select: () => ({ lean: async () => ({ enabled: true, timezone: 'Asia/Kolkata' }) }) }) };
  const result = await enqueuePreviousMonthReports({ queue, linkModel, settingsModel, now: new Date('2026-12-01T01:00:00Z') });
  assert.equal(result.status, 'COMPLETED');
  assert.equal(added.length, 1);
  assert.equal(added[0].name, 'MONTHLY_ANALYTICS_REPORT');
  assert.equal(added[0].data.month, '2026-11');
  assert.match(added[0].options.jobId, /^monthly-analytics-report-/);
});

test('monthly scheduler isolates invalid timezone settings per location', async () => {
  const added = [];
  const queue = { add: async (name, data, options) => { added.push({ name, data, options }); return { id: options.jobId }; } };
  const links = [
    { workspace: 'w-invalid', googleConnection: 'c1', accountResource: 'accounts/123', locationResource: 'accounts/123/locations/456' },
    { workspace: 'w-valid', googleConnection: 'c2', accountResource: 'accounts/789', locationResource: 'accounts/789/locations/012' },
  ];
  const linkModel = { find: () => ({ select: () => ({ lean: async () => links }) }) };
  const settingsModel = { findOne: ({ workspace }) => ({ select: () => ({ lean: async () => ({ enabled: true, timezone: workspace === 'w-invalid' ? 'Not/A-Timezone' : 'Asia/Kolkata' }) }) }) };
  const result = await enqueuePreviousMonthReports({ queue, linkModel, settingsModel, now: new Date('2026-12-01T01:00:00Z'), logger: { warn() {} } });
  assert.equal(result.status, 'PARTIAL');
  assert.equal(added.length, 1);
  assert.equal(added[0].data.workspace, 'w-valid');
  assert.equal(result.failures[0].code, 'invalid_report_timezone');
});
