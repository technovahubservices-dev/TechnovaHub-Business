import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { BRANDING } from '../config/branding.js';
import ExcelJS from 'exceljs';
import MonthlyReportSettings from '../models/MonthlyReportSettings.js';
import ClientReport from '../models/ClientReport.js';
import Business from '../models/Business.js';
import { assertTimezone } from '../services/postTimezone.js';
import { buildMonthlyReportPdf, createMonthlyAnalyticsReportService, normalizeRecipientEmail, sendReportEmail } from '../services/monthlyAnalyticsReportService.js';
import { hasLocationAccess } from '../services/workspaceAuthorization.js';

const accountIdPattern = /^\d+$/;
const locationIdPattern = /^\d+$/;
const workspaceId = (req) => req.workspace?.workspace?._id ?? req.workspace?._id;
const restrictedLocationRole = (access) => ['team_member', 'staff'].includes(access?.role);
const reportLocationAccess = (access, locationId) => {
  if (restrictedLocationRole(access)) return Array.isArray(access.locationIds) && access.locationIds.map(String).includes(String(locationId));
  return hasLocationAccess(access, locationId);
};
const reportLocationFilter = (access) => restrictedLocationRole(access)
  ? { locationId: { $in: Array.isArray(access.locationIds) ? access.locationIds.map(String) : [] } }
  : {};
const withoutPdfData = (report) => {
  if (!report || typeof report !== 'object') return report;
  const safe = { ...report };
  delete safe.pdfData;
  return safe;
};
const safeDiagnosticMessage = (value) => String(value ?? '')
  .replace(/https?:\/\/[^\s]+/gi, '[endpoint]')
  .replace(/bearer\s+[^\s]+/gi, 'Bearer [redacted]')
  .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '[email]')
  .replace(/(?:api[_-]?key|token|secret|password)[=:]?[^\s]+/gi, '[redacted]')
  .slice(0, 240);
const testEmailProviderError = (error) => {
  const provider = error?.response?.data?.error ?? error?.response?.data;
  return {
    httpStatus: error?.status ?? error?.response?.status ?? null,
    providerCode: typeof provider?.code === 'string' ? safeDiagnosticMessage(provider.code) : (typeof error?.code === 'string' ? safeDiagnosticMessage(error.code) : null),
    providerMessage: safeDiagnosticMessage(provider?.message ?? error?.message),
  };
};

export function createMonthlyReportController(dependencies = {}) {
  const settingsModel = dependencies.settingsModel ?? MonthlyReportSettings;
  const businessModel = dependencies.businessModel ?? Business;
  const reportService = dependencies.reportService ?? createMonthlyAnalyticsReportService(dependencies);
  const emailSender = dependencies.emailSender ?? sendReportEmail;
  async function getSettings(req, res) {
    const settings = await settingsModel.findOne({ workspace: workspaceId(req) }).lean();
    return res.json({ settings: { enabled: Boolean(settings?.enabled), recipientEmail: settings?.recipientEmail ?? '', timezone: settings?.timezone ?? 'Asia/Kolkata', postPublishedEmailEnabled: Boolean(settings?.postPublishedEmailEnabled) } });
  }
  async function list(req, res) {
    const reportModel = dependencies.reportModel ?? ClientReport;
    const access = req.workspace;
    const locationFilter = reportLocationFilter(access);
    const reports = await reportModel.find({ workspace: workspaceId(req), ...locationFilter }).sort('-month').limit(24).lean();
    return res.json({ reports: (reports ?? []).map(withoutPdfData) });
  }
  async function updateSettings(req, res) {
    const recipientEmail = normalizeRecipientEmail(req.body?.recipientEmail);
    if (req.body?.recipientEmail && !recipientEmail) return res.status(400).json({ error: 'Provide a valid reporting email address.', code: 'invalid_report_recipient' });
    const timezone = req.body?.timezone || 'Asia/Kolkata';
    try { assertTimezone(timezone); } catch { return res.status(400).json({ error: 'Provide a valid IANA reporting timezone.', code: 'invalid_report_timezone' }); }
    if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'Choose whether monthly reports are enabled.', code: 'invalid_report_enabled' });
    const update = { $set: { enabled: req.body.enabled, timezone, updatedBy: req.user._id } };
    if (recipientEmail) update.$set.recipientEmail = recipientEmail;
    else update.$unset = { recipientEmail: 1 };
    const settings = await settingsModel.findOneAndUpdate({ workspace: workspaceId(req) }, update, { upsert: true, new: true, setDefaultsOnInsert: true }).lean();
    return res.json({ settings: { enabled: Boolean(settings.enabled), recipientEmail: settings.recipientEmail ?? '', timezone: settings.timezone, postPublishedEmailEnabled: Boolean(settings.postPublishedEmailEnabled) } });
  }
  async function updatePostPublishedEmailSettings(req, res) {
    if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'Choose whether post-published email notifications are enabled.', code: 'invalid_post_email_enabled' });
    const hasRecipient = Object.prototype.hasOwnProperty.call(req.body ?? {}, 'recipientEmail');
    const recipientEmail = hasRecipient ? normalizeRecipientEmail(req.body?.recipientEmail) : undefined;
    if (hasRecipient && req.body?.recipientEmail && !recipientEmail) return res.status(400).json({ error: 'Provide a valid notification recipient email address.', code: 'invalid_post_email_recipient' });
    const update = { $set: { postPublishedEmailEnabled: req.body.enabled, updatedBy: req.user._id } };
    if (hasRecipient && recipientEmail) update.$set.recipientEmail = recipientEmail;
    if (hasRecipient && !recipientEmail) update.$unset = { recipientEmail: 1 };
    const settings = await settingsModel.findOneAndUpdate({ workspace: workspaceId(req) }, update, { upsert: true, new: true, setDefaultsOnInsert: true }).lean();
    return res.json({ settings: { enabled: Boolean(settings.enabled), recipientEmail: settings.recipientEmail ?? '', timezone: settings.timezone ?? 'Asia/Kolkata', postPublishedEmailEnabled: Boolean(settings.postPublishedEmailEnabled) } });
  }
  async function generate(req, res) {
    const accountId = String(req.body?.accountId ?? '');
    const locationId = String(req.body?.locationId ?? '');
    const connectionId = String(req.body?.connectionId ?? '');
    if (!accountIdPattern.test(accountId) || !locationIdPattern.test(locationId) || !mongoose.isObjectIdOrHexString(connectionId)) return res.status(400).json({ error: 'Choose a valid Google account, location and connection.', code: 'invalid_report_target' });
    if (!reportLocationAccess(req.workspace, locationId)) return res.status(403).json({ error: 'You do not have access to this Google location.', code: 'location_access_denied' });
    try {
      const result = await reportService.generateReport({ workspaceId: workspaceId(req), accountId, locationId, connectionId, userId: req.user._id, month: req.body?.month });
      if (result.status === 'SKIPPED') return res.status(409).json({ result });
      if (result.status === 'PROCESSING') return res.status(202).json({ result });
      return res.status(201).json({ report: result.report, result: { status: result.status, reportId: result.reportId, month: result.month } });
    } catch (error) {
      return res.status(error?.status || 502).json({ error: 'Monthly report generation failed.', code: error?.code ?? 'report_generation_failed' });
    }
  }
  async function send(req, res) {
    const accountId = String(req.body?.accountId ?? ''); const locationId = String(req.body?.locationId ?? ''); const connectionId = String(req.body?.connectionId ?? '');
    if (!accountIdPattern.test(accountId) || !locationIdPattern.test(locationId) || !mongoose.isObjectIdOrHexString(connectionId)) return res.status(400).json({ error: 'Choose a valid Google account, location and connection.', code: 'invalid_report_target' });
    if (!reportLocationAccess(req.workspace, locationId)) return res.status(403).json({ error: 'You do not have access to this Google location.', code: 'location_access_denied' });
    const requestId = typeof req.id === 'string' && req.id ? req.id : (typeof req.requestId === 'string' && req.requestId ? req.requestId : randomUUID());
    // Temporary development verification switch. Keep disabled in production; automatic jobs never set it.
    const manualForceSend = ['true', '1', 'yes'].includes(String(process.env.MONTHLY_REPORT_DEV_FORCE_RESEND ?? '').trim().toLowerCase());
    try { const result = await reportService.generateAndDeliver({ workspaceId: workspaceId(req), accountId, locationId, connectionId, userId: req.user._id, month: req.body?.month, force: true, deliver: true, manualForceSend, requestId }); if (result.status === 'ALREADY_SENT') return res.status(409).json({ error: 'This monthly report was already sent; no duplicate email was submitted.', code: result.reasonCode, result }); return res.status(result.status === 'SENT' ? 200 : result.status === 'SKIPPED' ? 409 : 202).json({ result }); }
    catch (error) { return res.status(error?.retryable ? 503 : 502).json({ error: error?.retryable ? 'Report email delivery is temporarily unavailable.' : 'Report email delivery failed.', code: error?.code ?? 'report_delivery_failed' }); }
  }
  async function retry(req, res) {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(400).json({ error: 'Invalid report ID.' });
    try { const existing = await (dependencies.reportModel ?? ClientReport).findOne({ _id: req.params.id, workspace: workspaceId(req) }).lean(); if (!existing) return res.status(404).json({ error: 'Report not found.' }); if (!existing.accountId || !existing.locationId || !existing.googleConnection) return res.status(409).json({ error: 'This legacy report has no linked Google location and cannot be retried automatically.', code: 'report_target_missing' }); if (!reportLocationAccess(req.workspace, existing.locationId)) return res.status(403).json({ error: 'You do not have access to this report location.', code: 'location_access_denied' }); const result = await reportService.retryReport({ reportId: req.params.id, workspaceId: workspaceId(req), userId: req.user._id }); if (result.status === 'NOT_FOUND') return res.status(404).json({ error: 'Report not found.' }); return res.status(result.status === 'SENT' ? 200 : 202).json({ result }); }
    catch (error) { return res.status(error?.retryable ? 503 : 502).json({ error: 'Report retry failed.', code: error?.code ?? 'report_retry_failed' }); }
  }
  async function testEmail(req, res) {
    const startedAt = Date.now(); const requestId = typeof req.id === 'string' && req.id ? req.id : (typeof req.requestId === 'string' && req.requestId ? req.requestId : randomUUID()); const currentWorkspace = workspaceId(req); const logger = req.logger ?? console; const diagnosticBase = { requestId, workspaceId: String(currentWorkspace), recipientConfigured: false, resendApiKeyPresent: Boolean(String(process.env.RESEND_API_KEY ?? '').trim()), senderConfigured: Boolean(normalizeRecipientEmail(process.env.RESEND_FROM_EMAIL) && String(process.env.RESEND_FROM_NAME ?? BRANDING.displayName).trim()) }; let diagnosticState = diagnosticBase; let stage = 'settings_lookup';
    logger.info?.('Monthly report test email started', { ...diagnosticBase, stage });
    try {
      const settings = await settingsModel.findOne({ workspace: currentWorkspace }).lean(); const recipientEmail = normalizeRecipientEmail(settings?.recipientEmail); const configured = { ...diagnosticBase, recipientConfigured: Boolean(recipientEmail) }; diagnosticState = configured;
      if (!recipientEmail) { logger.warn?.('Monthly report test email failed', { ...configured, failureStage: stage, elapsedMs: Date.now() - startedAt, reasonCode: 'report_recipient_missing' }); return res.status(409).json({ error: 'Configure a valid reporting email before sending a test.', code: 'report_recipient_missing' }); }
      stage = 'business_lookup'; const business = await businessModel.findById(currentWorkspace).select('businessName').lean(); const month = new Date().toISOString().slice(0, 7); const report = { month, coverageStart: `${month}-01`, coverageEnd: `${month}-01`, timezone: settings?.timezone || 'Asia/Kolkata', metrics: {}, performanceSeries: [], performanceCoverage: null, postOperations: null, unavailableReasons: { test: 'Test email; no report data was generated.' } };
      stage = 'pdf_generation'; const pdf = await buildMonthlyReportPdf({ report, businessName: business?.businessName || 'Business', locationName: 'Test email' });
      stage = 'resend_request'; const result = await emailSender({ recipientEmail, businessName: business?.businessName || 'Business', locationName: 'Test email', report, pdf, idempotencyKey: `monthly-report-test:${currentWorkspace}:${randomUUID()}` });
      logger.info?.('Monthly report test email completed', { ...configured, stage, status: 'SENT', elapsedMs: Date.now() - startedAt }); return res.json({ result: { status: 'SENT', messageId: result.messageId } });
    } catch (error) {
      const provider = testEmailProviderError(error); logger.warn?.('Monthly report test email failed', { ...diagnosticState, failureStage: stage, elapsedMs: Date.now() - startedAt, ...provider }); return res.status(error?.retryable ? 503 : 502).json({ error: 'Test email failed.', code: error?.code ?? 'test_email_failed' });
    }
  }
  async function exportReport(req, res) {
    const reportModel = dependencies.reportModel ?? ClientReport;
    if (!reportModel) return res.status(503).json({ error: 'Report storage is unavailable.', code: 'report_storage_unavailable' });
    const month = String(req.query?.month ?? '');
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: 'A valid report month is required.', code: 'invalid_report_month' });
    const filter = { workspace: workspaceId(req), month, ...(req.query?.locationId ? { locationId: String(req.query.locationId) } : {}) };
    let report = await reportModel.findOne(filter).lean();
    if (!report && req.query?.locationId) report = await reportModel.findOne({ workspace: workspaceId(req), month, locationId: { $exists: false } }).lean();
    if (!report) return res.status(404).json({ error: 'Report not found.' });
    if (!report.locationId && restrictedLocationRole(req.workspace)) return res.status(403).json({ error: 'You do not have access to this report location.', code: 'location_access_denied' });
    if (report.locationId && !reportLocationAccess(req.workspace, report.locationId)) return res.status(403).json({ error: 'You do not have access to this report location.', code: 'location_access_denied' });
    const format = String(req.query?.format ?? '').toLowerCase();
    const unavailable = (value) => value === null || value === undefined ? 'Unavailable' : value;
    if (format === 'pdf') {
      const pdf = await buildMonthlyReportPdf({ report, businessName: (await businessModel.findById(workspaceId(req)).select('businessName').lean())?.businessName || 'Business', locationName: report.locationName });
      res.type('application/pdf').set('Content-Disposition', `attachment; filename="report-${report.month}.pdf"`);
      return res.send(pdf);
    }
    if (format === 'xlsx') {
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet('Monthly report');
      sheet.addRow(['Business Profile monthly report']);
      sheet.addRow(['Month', report.month]);
      sheet.addRow(['Coverage', `${report.coverageStart || 'Not available'} to ${report.coverageEnd || 'Not available'}`]);
      sheet.addRow(['Timezone', report.timezone || 'Asia/Kolkata']);
      sheet.addRow([]);
      sheet.addRow(['Metric', 'Value', 'Status']);
      for (const [key, value] of Object.entries(report.metrics || {})) sheet.addRow([key, unavailable(value), report.metricStatus?.[key] || (value === null || value === undefined ? 'UNAVAILABLE' : 'AVAILABLE')]);
      sheet.addRow([]);
      sheet.addRow(['Search keyword', 'Exact value', 'Threshold']);
      for (const keyword of report.keywords || []) sheet.addRow([keyword.keyword || 'Unavailable', keyword.value ?? 'Unavailable', keyword.threshold ?? 'Unavailable']);
      sheet.addRow([]);
      sheet.addRow(['Daily Google metric', 'Date', 'Value']);
      for (const series of report.performanceSeries || []) for (const point of series.values || []) sheet.addRow([series.metric || 'Unavailable', point.date || 'Unavailable', point.value ?? 'Unavailable']);
      sheet.addRow([]);
      sheet.addRow(['Google Posts activity (internal operations)', 'Count']);
      for (const [key, value] of Object.entries(report.postOperations || {})) sheet.addRow([key, value ?? 'Unavailable']);
      sheet.addRow([]);
      sheet.addRow(['Unavailable metric', 'Reason']);
      for (const [key, reason] of Object.entries(report.unavailableReasons || {})) sheet.addRow([key, reason || 'Unavailable']);
      const buffer = await workbook.xlsx.writeBuffer();
      res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').set('Content-Disposition', `attachment; filename="report-${report.month}.xlsx"`);
      return res.send(Buffer.from(buffer));
    }
    if (format === 'csv') {
      const rows = Object.entries(report.metrics || {}).map(([key, value]) => `${key},${value === null || value === undefined ? '' : String(value).replaceAll(',', ' ')}`);
      res.type('text/csv').set('Content-Disposition', `attachment; filename="report-${report.month}.csv"`);
      return res.send(`metric,value\n${rows.join('\n')}\n`);
    }
    return res.status(400).json({ error: 'Choose PDF, Excel or CSV format.', code: 'invalid_report_format' });
  }
  return { list, getSettings, updateSettings, updatePostPublishedEmailSettings, generate, send, retry, testEmail, export: exportReport };
}
