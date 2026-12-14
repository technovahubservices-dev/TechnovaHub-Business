import PDFDocument from 'pdfkit';
import mongoose from 'mongoose';
import Business from '../models/Business.js';
import ClientReport from '../models/ClientReport.js';
import CustomerEnquiry from '../models/CustomerEnquiry.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import GooglePostPublicationOperation from '../models/GooglePostPublicationOperation.js';
import GoogleReview from '../models/GoogleReview.js';
import MonthlyReportSettings from '../models/MonthlyReportSettings.js';
import { analyticsCoverage, normalizeSeries } from '../controllers/googleAnalyticsController.js';
import { googlePerformanceClient } from './googlePerformanceClient.js';
import { assertTimezone, localWallTimeToUtc } from './postTimezone.js';

export const MONTHLY_REPORT_JOB = 'MONTHLY_ANALYTICS_REPORT';
export const MONTHLY_REPORT_TYPE = 'MONTHLY_ANALYTICS';
export const DEFAULT_REPORT_TIMEZONE = 'Asia/Kolkata';
export const MAX_KEYWORD_PAGES = 100;
export const PERFORMANCE_METRICS = Object.freeze([
  'WEBSITE_CLICKS', 'CALL_CLICKS', 'BUSINESS_DIRECTION_REQUESTS', 'MESSAGING_CLICKS',
  'BUSINESS_IMPRESSIONS_DESKTOP_MAPS', 'BUSINESS_IMPRESSIONS_MOBILE_MAPS',
  'BUSINESS_IMPRESSIONS_DESKTOP_SEARCH', 'BUSINESS_IMPRESSIONS_MOBILE_SEARCH',
]);
const metricFields = {
  impressions: ['BUSINESS_IMPRESSIONS_DESKTOP_SEARCH', 'BUSINESS_IMPRESSIONS_MOBILE_SEARCH'],
  mapsImpressions: ['BUSINESS_IMPRESSIONS_DESKTOP_MAPS', 'BUSINESS_IMPRESSIONS_MOBILE_MAPS'],
  websiteClicks: ['WEBSITE_CLICKS'],
  calls: ['CALL_CLICKS'],
  directionRequests: ['BUSINESS_DIRECTION_REQUESTS'],
  messagingClicks: ['MESSAGING_CLICKS'],
};
const monthPattern = /^\d{4}-(0[1-9]|1[0-2])$/;
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function partsInTimezone(timezone, now) {
  const values = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(now).filter((part) => part.type !== 'literal');
  return Object.fromEntries(values.map((part) => [part.type, Number(part.value)]));
}

export function previousCompletedMonth(timezone = DEFAULT_REPORT_TIMEZONE, now = new Date()) {
  assertTimezone(timezone);
  const current = partsInTimezone(timezone, now);
  const month = current.month === 1 ? 12 : current.month - 1;
  const year = current.month === 1 ? current.year - 1 : current.year;
  return `${year}-${String(month).padStart(2, '0')}`;
}

export function previousReportMonth(month) {
  if (!monthPattern.test(month)) throw new Error('A valid report month is required.');
  const year = Number(month.slice(0, 4));
  const monthNumber = Number(month.slice(5, 7));
  const previousYear = monthNumber === 1 ? year - 1 : year;
  const previousMonth = monthNumber === 1 ? 12 : monthNumber - 1;
  return `${previousYear}-${String(previousMonth).padStart(2, '0')}`;
}

export function reportPeriod(month, timezone = DEFAULT_REPORT_TIMEZONE, now = new Date()) {
  if (!monthPattern.test(month)) throw Object.assign(new Error('A valid report month is required.'), { code: 'invalid_report_month', status: 400 });
  assertTimezone(timezone);
  const current = `${partsInTimezone(timezone, now).year}-${String(partsInTimezone(timezone, now).month).padStart(2, '0')}`;
  if (month >= current) throw Object.assign(new Error('Only completed calendar months can be reported.'), { code: month === current ? 'incomplete_report_month' : 'future_report_month', status: 400 });
  const year = Number(month.slice(0, 4)); const monthNumber = Number(month.slice(5, 7));
  const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  return { month, timezone, startDate: `${month}-01`, endDate: `${month}-${String(lastDay).padStart(2, '0')}` };
}

export function reportDateBounds(period) {
  const start = localWallTimeToUtc(`${period.startDate}T00:00:00`, period.timezone);
  const nextLocal = new Date(`${period.endDate}T00:00:00.000Z`);
  nextLocal.setUTCDate(nextLocal.getUTCDate() + 1);
  const end = localWallTimeToUtc(`${nextLocal.toISOString().slice(0, 10)}T00:00:00`, period.timezone);
  return { start, end };
}

export function normalizeRecipientEmail(value) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return email && email.length <= 254 && emailPattern.test(email) ? email : '';
}

function safeError(error) {
  return String(error?.message ?? error ?? 'Report delivery failed.')
    .replace(/https?:\/\/[^\s]+/gi, '[endpoint]')
    .replace(/bearer\s+[^\s]+/gi, 'Bearer [redacted]')
    .replace(/(?:api[_-]?key|token|secret|password)[=:]?[^\s]+/gi, '[redacted]')
    .slice(0, 500);
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
}

function parseResource(value) {
  const match = /^accounts\/([^/]+)\/locations\/([^/]+)$/.exec(String(value ?? ''));
  return match ? { accountId: match[1], locationId: match[2] } : null;
}

function formatAddress(value) {
  if (!value || typeof value !== 'object') return 'Address unavailable';
  const lines = Array.isArray(value.addressLines) ? value.addressLines.filter(Boolean) : [];
  const pieces = [...lines, value.locality, value.administrativeArea, value.postalCode, value.regionCode].filter(Boolean);
  return pieces.length ? pieces.join(', ') : 'Address unavailable';
}

function sumMetrics(series, wanted) {
  const values = series.filter((item) => wanted.includes(item.metric)).flatMap((item) => item.values ?? [])
    .map((item) => item.value).filter((value) => typeof value === 'number' && Number.isFinite(value));
  return values.length ? values.reduce((sum, value) => sum + value, 0) : null;
}

async function fetchPerformance(token, location, period, client) {
  let responses;
  try {
    responses = [await client.multi(token, location, [...PERFORMANCE_METRICS], period.startDate, period.endDate)];
  } catch (error) {
    if (error?.response?.status !== 400) throw error;
    const results = await Promise.allSettled(PERFORMANCE_METRICS.map((metric) => client.multi(token, location, [metric], period.startDate, period.endDate)));
    const failure = results.find((result) => result.status === 'rejected' && result.reason?.response?.status !== 400);
    if (failure) throw failure.reason;
    responses = results.filter((result) => result.status === 'fulfilled').map((result) => result.value);
  }
  const series = responses.flatMap((response) => normalizeSeries(response, undefined));
  return {
    metrics: Object.fromEntries(Object.entries(metricFields).map(([field, metrics]) => [field, sumMetrics(series, metrics)])),
    series,
    coverage: analyticsCoverage(series, period),
  };
}

export async function fetchMonthlyKeywords(token, location, period, client, pageSize = 100) {
  const keywords = []; const seenTokens = new Set(); let pageToken; let nextPageToken = null; let reasonCode = 'complete'; let pagesFetched = 0;
  for (let page = 0; page < MAX_KEYWORD_PAGES; page += 1) {
    const response = await client.keywords(token, location, period.startDate, period.endDate, { pageSize, pageToken });
    pagesFetched += 1;
    for (const item of response.searchKeywordsCounts ?? []) keywords.push({ keyword: item.searchKeyword ?? null, value: item.insightsValue?.value ?? null, threshold: item.insightsValue?.threshold ?? null });
    nextPageToken = response.nextPageToken || null;
    if (!nextPageToken) break;
    if (seenTokens.has(nextPageToken)) { reasonCode = 'keyword_repeated_page_token'; break; }
    seenTokens.add(nextPageToken);
    if (page === MAX_KEYWORD_PAGES - 1) { reasonCode = 'keyword_page_limit'; break; }
    pageToken = nextPageToken;
  }
  return {
    keywords,
    coverage: {
      complete: reasonCode === 'complete',
      pagesFetched,
      reasonCode: reasonCode === 'complete' ? null : reasonCode,
      hasNextPage: Boolean(nextPageToken),
    },
  };
}

function comparison(previous, current) {
  if (!previous?.metrics || !current?.metrics) return null;
  const result = {};
  for (const key of Object.keys(current.metrics)) {
    const before = previous.metrics[key]; const after = current.metrics[key];
    if (typeof before !== 'number' || typeof after !== 'number') continue;
    result[key] = { previous: before, current: after, change: after - before };
  }
  return Object.keys(result).length ? result : null;
}

function drawKpi(document, x, y, width, label, value) {
  document.roundedRect(x, y, width, 54, 6).fillAndStroke('#f5f7fb', '#dfe4ee');
  document.fillColor('#5d6573').fontSize(8).text(label, x + 8, y + 8, { width: width - 16 });
  document.fillColor('#1d2530').fontSize(16).text(value === null || value === undefined ? 'Unavailable' : String(value), x + 8, y + 24, { width: width - 16 });
}

export function buildMonthlyReportPdf({ report, businessName = 'Business', locationName = 'Google Business Profile location', keywords = [], generatedAt = new Date() }) {
  const document = new PDFDocument({ margin: 42, size: 'A4', compress: false }); const chunks = [];
  document.on('data', (chunk) => chunks.push(chunk));
  const completed = new Promise((resolve, reject) => { document.on('end', () => resolve(Buffer.concat(chunks))); document.on('error', reject); });
  document.fillColor('#4d35c8').fontSize(25).text('TechnovaHub Business');
  document.fillColor('#202633').fontSize(18).text('Monthly Google Business Profile Report');
  document.fillColor('#687180').fontSize(10).text(`${businessName} · ${locationName}`);
  document.text(`${report.month} (${report.coverageStart} to ${report.coverageEnd}, ${report.timezone})`);
  document.moveDown();
  document.fillColor('#202633').fontSize(14).text('Executive summary');
  const metrics = report.metrics ?? {};
  document.fillColor('#4d5663').fontSize(10).text('This report uses Google Performance API data and stored workspace activity. Unavailable values are not treated as zero.');
  document.moveDown(0.5);
  const cards = [['Search impressions', metrics.impressions], ['Maps impressions', metrics.mapsImpressions], ['Website clicks', metrics.websiteClicks], ['Call clicks', metrics.calls], ['Direction requests', metrics.directionRequests], ['Messaging clicks', metrics.messagingClicks]];
  cards.forEach(([label, value], index) => drawKpi(document, 42 + (index % 3) * 170, document.y + Math.floor(index / 3) * 64, 155, label, value));
  document.y += 128;
  document.fillColor('#202633').fontSize(14).text('Daily Search and Maps trend');
  const series = Array.isArray(report.performanceSeries) ? report.performanceSeries : [];
  const points = new Map();
  for (const item of series) for (const value of item.values ?? []) { const row = points.get(value.date) ?? { search: null, maps: null }; const target = item.metric.includes('SEARCH') ? 'search' : item.metric.includes('MAPS') ? 'maps' : null; if (target && typeof value.value === 'number') row[target] = (row[target] ?? 0) + value.value; points.set(value.date, row); }
  const ordered = [...points.entries()].sort(([a], [b]) => a.localeCompare(b));
  if (!ordered.length) document.fillColor('#687180').fontSize(10).text('Daily trend unavailable.');
  else { const chartX = 58; const chartY = document.y + 8; const chartW = 470; const chartH = 120; const max = Math.max(1, ...ordered.flatMap(([, row]) => [row.search ?? 0, row.maps ?? 0])); document.strokeColor('#dfe4ee').moveTo(chartX, chartY).lineTo(chartX, chartY + chartH).lineTo(chartX + chartW, chartY + chartH).stroke(); const draw = (key, color) => { document.strokeColor(color); ordered.forEach(([, row], index) => { const x = chartX + (ordered.length === 1 ? 0 : (index / (ordered.length - 1)) * chartW); const y = chartY + chartH - ((row[key] ?? 0) / max) * chartH; if (index) document.lineTo(x, y); else document.moveTo(x, y); }); document.stroke(); }; draw('search', '#7654ec'); draw('maps', '#3980d8'); document.y = chartY + chartH + 28; document.fillColor('#687180').fontSize(9).text('Purple: Search · Blue: Maps · Missing days are not represented as zero.'); }
  document.moveDown(); document.fillColor('#202633').fontSize(14).text('Search keywords');
  if (report.dataSource?.googleKeywords === 'PARTIAL') document.fillColor('#8a5a00').fontSize(9).text('Keyword coverage incomplete: only the retrieved keyword pages are shown, and this report is not a complete keyword export.');
  else if (report.unavailableReasons?.googleKeywords) document.fillColor('#8a5a00').fontSize(9).text('Keyword coverage unavailable: the Google keyword response could not be completed.');
  if (!keywords.length) document.fillColor('#687180').fontSize(10).text('No keyword rows were returned for this period.');
  else keywords.forEach((item) => document.fillColor('#4d5663').fontSize(9).text(`${item.keyword || 'Unavailable'} — ${item.value !== null ? item.value : `< ${item.threshold ?? 'Unavailable'}`}`));
  document.moveDown(); document.fillColor('#202633').fontSize(14).text('Google Posts activity');
  const posts = report.postOperations;
  document.fillColor('#687180').fontSize(10).text(posts ? `Internal publication-operation counts (not Google post performance): published ${posts.published ?? 0}, failed ${posts.failed ?? 0}, scheduled ${posts.scheduled ?? 0}.` : 'Internal Google Posts operation counts unavailable.');
  document.moveDown(); document.fillColor('#202633').fontSize(14).text('Coverage and limitations');
  document.fillColor('#687180').fontSize(10).text(`Daily metric coverage: ${report.performanceCoverage?.complete === true ? 'Complete' : report.performanceCoverage?.complete === false ? 'Incomplete; missing days remain unavailable.' : 'Not available'}.`);
  if (report.previousComparison) document.text(`Previous-month comparison is available for ${Object.keys(report.previousComparison).length} numeric metrics.`);
  if (report.unavailableReasons && Object.keys(report.unavailableReasons).length) document.text('Some Google metrics were unavailable because the provider did not return usable data.');
  document.moveDown(); document.fontSize(8).text(`Generated ${new Date(generatedAt).toISOString()}`);
  document.end();
  return completed;
}

export function readResendConfig(env = process.env) {
  const apiKey = String(env.RESEND_API_KEY ?? '').trim(); const fromEmail = normalizeRecipientEmail(env.RESEND_FROM_EMAIL); const fromName = String(env.RESEND_FROM_NAME ?? 'TechnovaHub').trim().slice(0, 120);
  if (!apiKey || !fromEmail || !fromName) return null;
  return { apiKey, fromEmail, fromName };
}

export async function sendReportEmail({ config = readResendConfig(), recipientEmail, businessName, locationName, report, pdf, fetchImpl = globalThis.fetch, idempotencyKey }) {
  const to = normalizeRecipientEmail(recipientEmail);
  if (!config) throw Object.assign(new Error('Resend email configuration is missing.'), { code: 'resend_not_configured', retryable: false });
  if (!to) throw Object.assign(new Error('A valid report recipient is required.'), { code: 'report_recipient_missing', retryable: false });
  if (typeof fetchImpl !== 'function') throw Object.assign(new Error('Email transport is unavailable.'), { code: 'email_transport_unavailable', retryable: true });
  const providerFetch = fetchImpl;
  fetchImpl = async (...args) => {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timeout = controller ? setTimeout(() => controller.abort(), 30_000) : null;
    try {
      const [url, options = {}] = args;
      return await providerFetch(url, controller ? { ...options, signal: controller.signal } : options);
    }
    catch { throw Object.assign(new Error('The email provider request outcome is uncertain.'), { code: 'resend_transport_error', retryable: true }); }
    finally { if (timeout) clearTimeout(timeout); }
  };
  const safeBusinessName = escapeHtml(businessName || 'Business'); const safeLocationName = escapeHtml(locationName); const response = await fetchImpl('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json', ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}) }, body: JSON.stringify({ from: `${config.fromName} <${config.fromEmail}>`, to: [to], subject: `${businessName || 'Business'} — ${report.month} Google Business Profile report`, html: `<p>Hello,</p><p>Your monthly Google Business Profile report for <strong>${safeBusinessName}</strong>${safeLocationName ? ` (${safeLocationName})` : ''} is attached.</p><p>Unavailable metrics are labelled as unavailable and are not treated as zero.</p>`, attachments: [{ filename: `technovahub-report-${report.month}.pdf`, content: pdf.toString('base64') }] }) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.id) { const error = Object.assign(new Error(String(body.message ?? 'Resend rejected the report email.').slice(0, 240)), { code: response.status === 429 ? 'resend_rate_limited' : 'resend_rejected', status: response.status, retryable: response.status >= 500 || response.status === 429 }); throw error; }
  return { messageId: body.id };
}

async function postCounts(operationModel, scope, period) {
  if (typeof operationModel.aggregate !== 'function') return null;
  const { start, end } = reportDateBounds(period); const rows = await operationModel.aggregate([{ $match: { ...scope, $or: [{ status: 'PUBLISHED', publishedAt: { $gte: start, $lt: end } }, { status: 'FAILED', updatedAt: { $gte: start, $lt: end } }, { status: { $in: ['SCHEDULED', 'QUEUED'] }, scheduledAt: { $gte: start, $lt: end } }] } }, { $group: { _id: '$status', count: { $sum: 1 } } }]); const result = { published: 0, failed: 0, scheduled: 0 }; for (const row of rows ?? []) { if (row._id === 'PUBLISHED') result.published += Number(row.count) || 0; else if (row._id === 'FAILED') result.failed += Number(row.count) || 0; else if (['SCHEDULED', 'QUEUED'].includes(row._id)) result.scheduled += Number(row.count) || 0; } return result;
}

export function createMonthlyAnalyticsReportService(dependencies = {}) {
  const reportModel = dependencies.reportModel ?? ClientReport; const settingsModel = dependencies.settingsModel ?? MonthlyReportSettings; const linkModel = dependencies.linkModel ?? GoogleLocationLink; const businessModel = dependencies.businessModel ?? Business; const reviewModel = dependencies.reviewModel ?? GoogleReview; const operationModel = dependencies.operationModel ?? GooglePostPublicationOperation; const enquiryModel = dependencies.enquiryModel ?? CustomerEnquiry; const performanceClient = dependencies.performanceClient ?? googlePerformanceClient; const connectionService = dependencies.connectionService; const fetchImpl = dependencies.fetchImpl ?? globalThis.fetch; const resendConfig = dependencies.resendConfig ?? readResendConfig();
  async function generateAndDeliver({ workspaceId, accountId, locationId, connectionId, userId, month, force = false, deliver = true, now = new Date() }) {
    const settings = await settingsModel.findOne({ workspace: workspaceId }).lean(); const timezone = settings?.timezone || DEFAULT_REPORT_TIMEZONE; const period = reportPeriod(month || previousCompletedMonth(timezone, now), timezone, now); if (!force && !settings?.enabled) return { status: 'SKIPPED', reasonCode: 'monthly_reports_disabled', month: period.month };
    const recipient = normalizeRecipientEmail(settings?.recipientEmail); const scope = { workspace: workspaceId, googleConnection: connectionId, accountId: String(accountId), locationId: String(locationId) }; const reportFilter = { workspace: workspaceId, month: period.month, locationId: String(locationId) }; const idempotencyKey = `${workspaceId}:${locationId}:${period.month}:${MONTHLY_REPORT_TYPE}`; const existing = await reportModel.findOne(reportFilter).lean(); if (deliver && existing?.deliveryStatus === 'SENT') return { status: 'SENT', reportId: existing._id, month: period.month, report: existing }; const nowDate = new Date(now); const leaseUntil = new Date(nowDate.getTime() + 30 * 60 * 1000); if (existing && ['PROCESSING', 'SENDING'].includes(existing.deliveryStatus) && existing.deliveryLeaseUntil && new Date(existing.deliveryLeaseUntil) > nowDate) return { status: 'PROCESSING', reasonCode: 'delivery_in_progress', reportId: existing._id, month: period.month };
    const link = await linkModel.findOne({ workspace: workspaceId, googleConnection: connectionId, accountResource: `accounts/${accountId}`, locationResource: `accounts/${accountId}/locations/${locationId}`, status: 'linked' }).lean(); if (!link) return { status: 'SKIPPED', reasonCode: 'location_not_linked', month: period.month };
    let claimed; try { claimed = await reportModel.findOneAndUpdate({ ...reportFilter, $or: [{ deliveryStatus: { $nin: ['PROCESSING', 'SENDING', 'SENT'] } }, { deliveryLeaseUntil: { $lte: nowDate } }, { deliveryLeaseUntil: { $exists: false } }] }, { $set: { workspace: workspaceId, month: period.month, locationId: String(locationId), accountId: String(accountId), googleConnection: connectionId, idempotencyKey, reportType: MONTHLY_REPORT_TYPE, deliveryStatus: 'PROCESSING', deliveryLeaseUntil: leaseUntil }, $setOnInsert: { metrics: {}, createdBy: userId || link.linkedBy } }, { upsert: true, new: true, setDefaultsOnInsert: true }).lean(); } catch (error) { if (error?.code === 11000) return { status: 'PROCESSING', reasonCode: 'delivery_claim_race', month: period.month }; throw error; } if (!claimed) return { status: 'PROCESSING', reasonCode: 'delivery_claimed_elsewhere', reportId: existing?._id, month: period.month };
    let performance = null; let keywords = []; let keywordCoverage = null; const unavailableReasons = {};
    if (!connectionService?.withAccessToken) {
      unavailableReasons.googlePerformance = 'Google connection is unavailable.';
      unavailableReasons.googleKeywords = 'Google connection is unavailable.';
      keywordCoverage = { complete: false, pagesFetched: 0, reasonCode: 'keyword_connection_unavailable', hasNextPage: false };
    }
    else { const tokenResult = await connectionService.withAccessToken(userId || link.linkedBy, async (token) => { const result = {}; try { result.performance = await fetchPerformance(token, `locations/${locationId}`, period, performanceClient); } catch (error) { result.performanceError = safeError(error); } try { const keywordResult = await fetchMonthlyKeywords(token, `locations/${locationId}`, period, performanceClient); result.keywords = keywordResult.keywords; result.keywordCoverage = keywordResult.coverage; } catch (error) { result.keywordsError = safeError(error); result.keywordCoverage = { complete: false, pagesFetched: 0, reasonCode: 'keyword_fetch_failed', hasNextPage: false }; } return result; }, { workspace: workspaceId, connectionId }); if (tokenResult?.providerError) { unavailableReasons.googlePerformance = safeError(tokenResult.providerError); unavailableReasons.googleKeywords = 'Google keyword data is unavailable because the connection could not access the provider.'; keywordCoverage = { complete: false, pagesFetched: 0, reasonCode: 'keyword_provider_unavailable', hasNextPage: false }; } const tokenData = tokenResult?.data ?? tokenResult; performance = tokenData?.performance ?? null; keywords = tokenData?.keywords ?? []; keywordCoverage = tokenData?.keywordCoverage ?? keywordCoverage; if (tokenData?.performanceError) unavailableReasons.googlePerformance = tokenData.performanceError; if (tokenData?.keywordsError) unavailableReasons.googleKeywords = tokenData.keywordsError; }
    if (keywordCoverage?.complete === false && !unavailableReasons.googleKeywords) unavailableReasons.googleKeywords = keywordCoverage.reasonCode === 'keyword_page_limit' ? 'Keyword coverage is incomplete because the pagination safety limit was reached.' : 'Keyword coverage is incomplete because pagination did not complete.';
    const { start, end } = reportDateBounds(period); const [reviews, enquiries, postOperations, business] = await Promise.all([reviewModel.countDocuments({ ...scope, createTime: { $gte: start, $lt: end } }), enquiryModel.countDocuments({ workspace: workspaceId, createdAt: { $gte: start, $lt: end } }), postCounts(operationModel, { ...scope }, period), businessModel.findById(workspaceId).select('businessName').lean()]);
    const metrics = performance?.metrics ?? { impressions: null, mapsImpressions: null, websiteClicks: null, calls: null, directionRequests: null, messagingClicks: null };
    const previousMonth = previousReportMonth(period.month);
    const previous = await reportModel.findOne({ workspace: workspaceId, month: previousMonth, locationId: String(locationId) }).lean();
    const locationName = link.displayName || 'Google Business Profile location';
    const partialKeywordReasons = new Set(['keyword_page_limit', 'keyword_repeated_page_token']);
    const keywordStatus = partialKeywordReasons.has(keywordCoverage?.reasonCode) ? 'PARTIAL' : unavailableReasons.googleKeywords ? 'UNAVAILABLE' : 'AVAILABLE';
    const report = { workspace: workspaceId, month: period.month, locationId: String(locationId), accountId: String(accountId), googleConnection: connectionId, locationName, locationAddress: link.address, timezone, coverageStart: period.startDate, coverageEnd: period.endDate, metrics: { ...metrics, newReviews: reviews, newEnquiries: enquiries }, metricStatus: Object.fromEntries(Object.keys(metrics).map((key) => [key, unavailableReasons.googlePerformance ? 'UNAVAILABLE' : metrics[key] === null ? 'UNAVAILABLE' : 'AVAILABLE'])), performanceSeries: performance?.series ?? [], performanceCoverage: performance?.coverage ?? null, keywords, postOperations, previousComparison: comparison(previous, { metrics }), dataSource: { googlePerformance: unavailableReasons.googlePerformance ? 'UNAVAILABLE' : 'AVAILABLE', googleKeywords: keywordStatus, application: 'stored workspace data' }, unavailableReasons, availableMetrics: Object.entries(metrics).filter(([, value]) => value !== null).map(([key]) => key), recipientEmail: recipient || undefined, idempotencyKey, reportType: MONTHLY_REPORT_TYPE, deliveryError: deliver && !recipient ? 'No valid monthly report recipient is configured.' : undefined };
    const deliveryStatus = deliver ? (recipient ? 'PROCESSING' : 'SKIPPED') : 'NOT_REQUESTED';
    const saved = await reportModel.findOneAndUpdate({ _id: claimed._id }, { $set: { ...report, deliveryStatus, deliveryLeaseUntil: deliver && recipient ? leaseUntil : undefined }, $setOnInsert: { createdBy: userId || link.linkedBy } }, { upsert: false, new: true, setDefaultsOnInsert: true }).lean();
    if (!deliver) { await reportModel.updateOne({ _id: claimed._id, deliveryStatus: 'NOT_REQUESTED' }, { $unset: { deliveryLeaseUntil: 1, deliveryError: 1 } }); return { status: 'GENERATED', reportId: claimed._id, month: period.month, report: saved ?? report }; }
    if (!recipient) { await reportModel.updateOne({ _id: claimed._id }, { $set: { deliveryStatus: 'SKIPPED', deliveryError: 'No valid monthly report recipient is configured.' }, $unset: { deliveryLeaseUntil: 1 } }); return { status: 'SKIPPED', reasonCode: 'report_recipient_missing', reportId: claimed._id, month: period.month, report: saved ?? report }; }
    let pdf;
    try { pdf = await buildMonthlyReportPdf({ report: saved ?? report, businessName: business?.businessName, locationName, keywords }); }
    catch (error) { await reportModel.updateOne({ _id: claimed._id, deliveryStatus: 'PROCESSING' }, { $set: { deliveryStatus: 'FAILED', deliveryError: safeError(error) }, $unset: { deliveryLeaseUntil: 1 } }).catch(() => {}); throw error; }
    const sending = await reportModel.findOneAndUpdate({ _id: claimed._id, deliveryStatus: 'PROCESSING', deliveryLeaseUntil: { $gt: new Date() } }, { $set: { pdfData: pdf, deliveryStatus: 'SENDING', deliveryLeaseUntil: new Date(Date.now() + 30 * 60 * 1000) }, $inc: { deliveryAttempts: 1 } }, { new: true }).lean(); if (!sending) return { status: 'PROCESSING', reasonCode: 'delivery_claim_lost', reportId: claimed._id, month: period.month };
    try { const sent = await sendReportEmail({ config: resendConfig, recipientEmail: recipient, businessName: business?.businessName || 'Business', locationName, report: saved ?? report, pdf, fetchImpl, idempotencyKey }); await reportModel.updateOne({ _id: claimed._id, deliveryStatus: 'SENDING' }, { $set: { deliveryStatus: 'SENT', resendMessageId: sent.messageId, sentAt: new Date(), deliveryError: undefined }, $unset: { deliveryLeaseUntil: 1 } }); return { status: 'SENT', reportId: claimed._id, messageId: sent.messageId, month: period.month }; } catch (error) { const status = error?.retryable ? 'UNCERTAIN' : 'FAILED'; await reportModel.updateOne({ _id: claimed._id, deliveryStatus: 'SENDING' }, { $set: { deliveryStatus: status, deliveryError: safeError(error) }, $unset: { deliveryLeaseUntil: 1 } }); if (error?.retryable) error.reportId = claimed._id; throw error; }
  }
  async function generateReport(input) { return generateAndDeliver({ ...input, force: true, deliver: false }); }
  async function retryReport({ reportId, workspaceId, userId }) { const report = await reportModel.findOne({ _id: reportId, workspace: workspaceId }).lean(); if (!report) return { status: 'NOT_FOUND', reasonCode: 'report_not_found' }; return generateAndDeliver({ workspaceId, accountId: report.accountId, locationId: report.locationId, connectionId: report.googleConnection, userId, month: report.month, force: true }); }
  return { generateAndDeliver, generateReport, retryReport };
}

export const monthlyReportModels = { ClientReport, MonthlyReportSettings, GoogleLocationLink, Business, GoogleReview, CustomerEnquiry, GooglePostPublicationOperation };
