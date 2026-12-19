import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import fs from 'node:fs';
import { createMonthlyReportController } from '../controllers/monthlyReportController.js';

const workspace = '507f1f77bcf86cd799439011';
const req = (overrides = {}) => ({ workspace: { workspace: { _id: workspace } }, user: { _id: '507f1f77bcf86cd799439012' }, body: {}, query: {}, params: {}, ...overrides });
function response() { return { statusCode: 200, headers: {}, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; }, type(value) { this.headers.type = value; return this; }, set(name, value) { this.headers[name] = value; return this; }, send(value) { this.body = value; return this; } }; }
function chain(value) { return { lean: async () => value }; }

test('monthly report settings are workspace scoped and validate recipients/timezones', async () => {
  let saved;
  const settingsModel = {
    findOne: () => chain({ enabled: false, recipientEmail: '', timezone: 'Asia/Kolkata' }),
    findOneAndUpdate: (_filter, update) => { saved = update.$set; return chain({ enabled: saved.enabled, recipientEmail: saved.recipientEmail, timezone: saved.timezone }); },
  };
  const controller = createMonthlyReportController({ settingsModel });
  const getRes = response(); await controller.getSettings(req(), getRes); assert.deepEqual(getRes.body.settings, { enabled: false, recipientEmail: '', timezone: 'Asia/Kolkata', postPublishedEmailEnabled: false });
  const invalidRes = response(); await controller.updateSettings(req({ body: { enabled: true, recipientEmail: 'bad', timezone: 'Asia/Kolkata' } }), invalidRes); assert.equal(invalidRes.statusCode, 400); assert.equal(saved, undefined);
  const validRes = response(); await controller.updateSettings(req({ body: { enabled: true, recipientEmail: 'Owner@Example.com', timezone: 'Asia/Kolkata' } }), validRes); assert.equal(validRes.statusCode, 200); assert.equal(saved.recipientEmail, 'owner@example.com'); assert.equal(saved.enabled, true);
});

test('clearing the reporting recipient removes the persisted email with $unset', async () => {
  let update;
  const settingsModel = { findOneAndUpdate: (_filter, nextUpdate) => { update = nextUpdate; return chain({ enabled: false, timezone: 'Asia/Kolkata' }); } };
  const controller = createMonthlyReportController({ settingsModel });
  const res = response();
  await controller.updateSettings(req({ body: { enabled: false, recipientEmail: '', timezone: 'Asia/Kolkata' } }), res);
  assert.deepEqual(update.$unset, { recipientEmail: 1 });
  assert.equal(Object.prototype.hasOwnProperty.call(update.$set, 'recipientEmail'), false);
});

test('monthly report history respects member location assignments', async () => {
  let filter;
  const reportModel = { find: (input) => { filter = input; return { sort: () => ({ limit: () => ({ lean: async () => [] }) }) }; } };
  const controller = createMonthlyReportController({ reportModel });
  const res = response();
  await controller.list({ workspace: { _id: workspace, role: 'team_member', locationIds: ['456'] } }, res);
  assert.deepEqual(filter.locationId, { $in: ['456'] });
});

test('team members without assigned locations see no report history and report history omits pdfData', async () => {
  let filter;
  const reportModel = { find: (input) => { filter = input; return { sort: () => ({ limit: () => ({ lean: async () => [{ _id: 'r1', locationId: '456', pdfData: Buffer.from('private'), month: '2026-11' }] }) }) }; } };
  const controller = createMonthlyReportController({ reportModel });
  const res = response();
  await controller.list({ workspace: { _id: workspace, role: 'team_member', locationIds: [] } }, res);
  assert.deepEqual(filter.locationId, { $in: [] });
  assert.equal(Object.prototype.hasOwnProperty.call(res.body.reports[0], 'pdfData'), false);
});

test('team members cannot export an unscoped legacy report', async () => {
  const reportModel = { findOne: () => chain({ month: '2026-11', metrics: { newReviews: 1 } }) };
  const controller = createMonthlyReportController({ reportModel });
  const res = response();
  await controller.export(req({ workspace: { _id: workspace, role: 'team_member', locationIds: ['456'] }, query: { month: '2026-11', locationId: '456', format: 'csv' } }), res);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'location_access_denied');
});

test('administrator send and retry delegate to the shared idempotent service', async () => {
  const calls = [];
  const reportService = { generateAndDeliver: async (input) => { calls.push(['send', input]); return { status: 'SENT', reportId: 'r1' }; }, retryReport: async (input) => { calls.push(['retry', input]); return { status: 'SENT', reportId: 'r1' }; } };
  const reportModel = { findOne: () => chain({ _id: '507f1f77bcf86cd799439013', accountId: '123', locationId: '456', googleConnection: '507f1f77bcf86cd799439014' }) };
  const controller = createMonthlyReportController({ reportService, reportModel });
  const sendRes = response(); await controller.send(req({ id: 'request-1', body: { accountId: '123', locationId: '456', connectionId: '507f1f77bcf86cd799439013', month: '2026-11' } }), sendRes); assert.equal(sendRes.statusCode, 200); assert.equal(calls[0][1].workspaceId, workspace); assert.equal(calls[0][1].requestId, 'request-1'); assert.equal(calls[0][1].deliver, true);
  const retryRes = response(); await controller.retry(req({ params: { id: '507f1f77bcf86cd799439013' } }), retryRes); assert.equal(retryRes.statusCode, 200); assert.equal(calls[1][0], 'retry');
});

test('manual send does not claim a previously accepted delivery as a new email', async () => {
  const reportService = { generateAndDeliver: async () => ({ status: 'ALREADY_SENT', reasonCode: 'report_already_sent', reportId: 'r1', month: '2026-11' }) };
  const controller = createMonthlyReportController({ reportService });
  const res = response();
  await controller.send(req({ body: { accountId: '123', locationId: '456', connectionId: '507f1f77bcf86cd799439013', month: '2026-11' } }), res);
  assert.equal(res.statusCode, 409);
  assert.match(res.body.error, /already sent/i);
  assert.equal(res.body.result.reasonCode, 'report_already_sent');
});

test('manual send enables the explicitly gated development force-send mode', async () => {
  let input;
  const previous = process.env.MONTHLY_REPORT_DEV_FORCE_RESEND;
  process.env.MONTHLY_REPORT_DEV_FORCE_RESEND = ' TRUE ';
  try {
    const controller = createMonthlyReportController({ reportService: { generateAndDeliver: async (value) => { input = value; return { status: 'SENT', messageId: 're-dev' }; } } });
    const res = response();
    await controller.send(req({ body: { accountId: '123', locationId: '456', connectionId: '507f1f77bcf86cd799439013', month: '2026-11' } }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(input.manualForceSend, true);
    assert.equal(input.deliver, true);
    assert.equal(res.body.result.messageId, 're-dev');
  } finally {
    if (previous === undefined) delete process.env.MONTHLY_REPORT_DEV_FORCE_RESEND;
    else process.env.MONTHLY_REPORT_DEV_FORCE_RESEND = previous;
  }
});

test('manual Send rejects an unauthorized location before calling the report service', async () => {
  let called = false;
  const controller = createMonthlyReportController({ reportService: { generateAndDeliver: async () => { called = true; return { status: 'SENT' }; } } });
  const res = response();
  await controller.send(req({ workspace: { workspace: { _id: workspace }, role: 'team_member', locationIds: ['999'] }, body: { accountId: '123', locationId: '456', connectionId: '507f1f77bcf86cd799439013', month: '2026-11' } }), res);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'location_access_denied');
  assert.equal(called, false);
});

test('manual send surfaces report/PDF generation failures without claiming delivery', async () => {
  const reportService = { generateAndDeliver: async () => { throw Object.assign(new Error('pdf failed'), { code: 'pdf_generation_failed', status: 502 }); } };
  const controller = createMonthlyReportController({ reportService });
  const res = response();
  await controller.send(req({ body: { accountId: '123', locationId: '456', connectionId: '507f1f77bcf86cd799439013', month: '2026-11' } }), res);
  assert.equal(res.statusCode, 502);
  assert.equal(res.body.code, 'pdf_generation_failed');
  assert.equal(res.body.error, 'Report email delivery failed.');
});

test('manual send returns a failure when Resend rejects the request', async () => {
  const reportService = { generateAndDeliver: async () => { throw Object.assign(new Error('provider rejected'), { code: 'resend_rejected', status: 400, retryable: false }); } };
  const controller = createMonthlyReportController({ reportService });
  const res = response();
  await controller.send(req({ body: { accountId: '123', locationId: '456', connectionId: '507f1f77bcf86cd799439013', month: '2026-11' } }), res);
  assert.equal(res.statusCode, 502);
  assert.equal(res.body.code, 'resend_rejected');
  assert.equal(res.body.error, 'Report email delivery failed.');
});

test('test email logs a correlation ID and safe provider diagnostics on success', async () => {
  const logs = [];
  const keys = [];
  const controller = createMonthlyReportController({
    settingsModel: { findOne: () => chain({ recipientEmail: 'owner@example.com', timezone: 'Asia/Kolkata' }) },
    businessModel: { findById: () => ({ select: () => chain({ businessName: 'Demo Business' }) }) },
    emailSender: async (input) => { keys.push(input.idempotencyKey); return { messageId: 'resend-id' }; },
  });
  const res = response();
  await controller.testEmail(req({ id: 'test-request-1', logger: { info: (...args) => logs.push(args), warn: (...args) => logs.push(args) } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.result.status, 'SENT');
  const completed = logs.find(([message]) => message === 'Monthly report test email completed');
  assert.ok(completed);
  assert.equal(completed[1].requestId, 'test-request-1');
  assert.equal(completed[1].workspaceId, workspace);
  assert.equal(completed[1].recipientConfigured, true);
  assert.equal(typeof completed[1].elapsedMs, 'number');
  assert.equal(Object.prototype.hasOwnProperty.call(completed[1], 'recipientEmail'), false);
  const second = response();
  await controller.testEmail(req({ id: 'test-request-2', logger: { info: (...args) => logs.push(args), warn: (...args) => logs.push(args) } }), second);
  assert.equal(second.statusCode, 200);
  assert.equal(keys.length, 2);
  assert.notEqual(keys[0], keys[1]);
});

test('test email intentionally uses a one-day data-free preview period', async () => {
  let input;
  const controller = createMonthlyReportController({
    settingsModel: { findOne: () => chain({ recipientEmail: 'owner@example.com', timezone: 'Asia/Kolkata' }) },
    businessModel: { findById: () => ({ select: () => chain({ businessName: 'Demo Business' }) }) },
    emailSender: async (value) => { input = value; return { messageId: 'preview' }; },
  });
  const res = response();
  await controller.testEmail(req(), res);
  assert.equal(res.statusCode, 200);
  assert.equal(input.report.coverageStart, input.report.coverageEnd);
  assert.equal(input.report.unavailableReasons.test, 'Test email; no report data was generated.');
  assert.deepEqual(input.report.metrics, {});
});

test('test email returns a safe failure and logs provider status without secrets', async () => {
  const logs = [];
  const controller = createMonthlyReportController({
    settingsModel: { findOne: () => chain({ recipientEmail: 'owner@example.com', timezone: 'Asia/Kolkata' }) },
    businessModel: { findById: () => ({ select: () => chain({ businessName: 'Demo Business' }) }) },
    emailSender: async () => { const error = Object.assign(new Error('provider token=super-secret'), { code: 'resend_rejected', status: 401, retryable: false }); throw error; },
  });
  const res = response();
  await controller.testEmail(req({ id: 'test-request-2', logger: { info: (...args) => logs.push(args), warn: (...args) => logs.push(args) } }), res);
  assert.equal(res.statusCode, 502);
  assert.deepEqual(res.body, { error: 'Test email failed.', code: 'resend_rejected' });
  const failed = logs.find(([message]) => message === 'Monthly report test email failed');
  assert.ok(failed);
  assert.equal(failed[1].requestId, 'test-request-2');
  assert.equal(failed[1].httpStatus, 401);
  assert.equal(failed[1].providerCode, 'resend_rejected');
  assert.match(failed[1].providerMessage, /redacted/);
  assert.doesNotMatch(JSON.stringify(failed[1]), /super-secret/);
  assert.doesNotMatch(JSON.stringify(failed[1]), /owner@example\.com/);
});

test('test email rejects a missing recipient before invoking Resend', async () => {
  let called = false;
  const controller = createMonthlyReportController({
    settingsModel: { findOne: () => chain({ recipientEmail: '' }) },
    emailSender: async () => { called = true; return { messageId: 'unexpected' }; },
  });
  const res = response();
  await controller.testEmail(req({ logger: { info: () => {}, warn: () => {} } }), res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'report_recipient_missing');
  assert.equal(called, false);
});

test('existing Generate action delegates to report generation without email delivery', async () => {
  let input;
  const controller = createMonthlyReportController({
    reportService: { generateReport: async (value) => { input = value; return { status: 'GENERATED', reportId: 'r1', month: '2026-11', report: { _id: 'r1', keywords: [{ keyword: 'demo' }] } }; } },
  });
  const res = response();
  await controller.generate(req({ body: { month: '2026-11', accountId: '123', locationId: '456', connectionId: '507f1f77bcf86cd799439013' } }), res);
  assert.equal(res.statusCode, 201);
  assert.deepEqual(res.body.report.keywords, [{ keyword: 'demo' }]);
  assert.equal(input.month, '2026-11');
  assert.equal(input.accountId, '123');
  assert.equal(input.locationId, '456');
  assert.equal(input.connectionId, '507f1f77bcf86cd799439013');
});

test('reports route connects the existing Generate action to the monthly controller', () => {
  const source = fs.readFileSync(new URL('../routes/reportRoutes.js', import.meta.url), 'utf8');
  assert.match(source, /r\.post\('\/',admin,m\.generate\)/);
  assert.doesNotMatch(source, /r\.post\('\/',admin,c\.generate\)/);
});

test('retry rejects a report outside the administrator location assignment', async () => {
  let called = false;
  const controller = createMonthlyReportController({
    reportModel: { findOne: () => chain({ _id: '507f1f77bcf86cd799439013', accountId: '123', locationId: '999', googleConnection: '507f1f77bcf86cd799439014' }) },
    reportService: { retryReport: async () => { called = true; return { status: 'SENT' }; } },
  });
  const res = response();
  await controller.retry(req({ workspace: { workspace: { _id: workspace }, role: 'administrator', locationIds: ['456'] }, params: { id: '507f1f77bcf86cd799439013' } }), res);
  assert.equal(res.statusCode, 403);
  assert.equal(called, false);
});

test('monthly exports return a PDF or parseable XLSX from the same saved report', async () => {
  const report = { month: '2026-11', locationId: '456', locationName: 'Main', coverageStart: '2026-11-01', coverageEnd: '2026-11-30', timezone: 'Asia/Kolkata', metrics: { websiteClicks: 4, impressions: null }, metricStatus: { websiteClicks: 'AVAILABLE', impressions: 'UNAVAILABLE' }, keywords: [{ keyword: 'demo', value: null, threshold: '10' }], performanceSeries: [], performanceCoverage: { complete: false } };
  const reportModel = { findOne: () => chain(report) };
  const businessModel = { findById: () => ({ select: () => chain({ businessName: 'Demo' }) }) };
  const controller = createMonthlyReportController({ reportModel, businessModel });
  const pdfRes = response(); await controller.export(req({ query: { month: '2026-11', locationId: '456', format: 'pdf' } }), pdfRes); assert.equal(pdfRes.headers.type, 'application/pdf'); assert.equal(pdfRes.body.subarray(0, 4).toString(), '%PDF');
  const xlsxRes = response(); await controller.export(req({ query: { month: '2026-11', locationId: '456', format: 'xlsx' } }), xlsxRes); assert.equal(xlsxRes.body.subarray(0, 2).toString(), 'PK'); const workbook = new ExcelJS.Workbook(); await workbook.xlsx.load(xlsxRes.body); assert.equal(workbook.getWorksheet('Monthly report').getCell('B6').value, 'Value'); assert.equal(workbook.getWorksheet('Monthly report').getCell('B7').value, 4); assert.equal(workbook.getWorksheet('Monthly report').getCell('B8').value, 'Unavailable');
});

test('monthly export preserves the legacy CSV format', async () => {
  const reportModel = { findOne: () => chain({ month: '2026-11', metrics: { newReviews: 2, impressions: null } }) };
  const controller = createMonthlyReportController({ reportModel });
  const res = response();
  await controller.export(req({ query: { month: '2026-11', format: 'csv' } }), res);
  assert.equal(res.headers.type, 'text/csv');
  assert.match(res.body, /metric,value/);
  assert.match(res.body, /newReviews,2/);
});

