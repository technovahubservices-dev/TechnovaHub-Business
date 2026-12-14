import PDFDocument from 'pdfkit';
import mongoose from 'mongoose';
import { createHash, randomUUID } from 'node:crypto';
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
const developmentForceResendEnabled = () => ['true', '1', 'yes'].includes(String(process.env.MONTHLY_REPORT_DEV_FORCE_RESEND ?? '').trim().toLowerCase());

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

/* Legacy cursor-driven renderer retained for historical compatibility; the exported renderer below is authoritative.
  document.fillColor('#687180').fontSize(10).text(`${businessName} · ${locationName}`);
  document.text(`${report.month} (${report.coverageStart} to ${report.coverageEnd}, ${report.timezone})`);
  document.moveDown();
  document.fillColor('#202633').fontSize(14).text('Executive summary');
  const metrics = report.metrics ?? {};
  document.fillColor('#4d5663').fontSize(10).text('This report uses Google Performance API data and stored workspace activity. Unavailable values are not treated as zero.');
  document.moveDown(0.5);
  const cards = [['Search impressions', metrics.impressions], ['Maps impressions', metrics.mapsImpressions], ['Website clicks', metrics.websiteClicks], ['Call clicks', metrics.calls], ['Direction requests', metrics.directionRequests], ['Messaging clicks', metrics.messagingClicks]];
  cards.forEach(([label, value], index) => drawKpiLegacy(document, 42 + (index % 3) * 170, document.y + Math.floor(index / 3) * 64, 155, label, value));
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
  document.fillColor('#687180').fontSize(10).text(`Daily metric coverage: ${report.performanceCoverage?.complete === true ? 'Complete' : report.performanceCoverage?.complete === false ? 'Incomplete; missing days remain unavailable' : 'Not available'}.`);
  if (report.previousComparison) document.text(`Previous-month comparison is available for ${Object.keys(report.previousComparison).length} numeric metric${Object.keys(report.previousComparison).length === 1 ? '' : 's'}.`);
  if (report.unavailableReasons && Object.keys(report.unavailableReasons).length) document.text('Some Google metrics were unavailable because the provider did not return usable data.');
  document.moveDown(); document.fontSize(8).text(`Generated ${new Date(generatedAt).toISOString()}`);
  document.end();
  return completed;
}

*/
const REPORT_PAGE_LAYOUT = Object.freeze({ width: 595.28, height: 841.89, margin: 42, footerY: 760, contentBottom: 744 });
const REPORT_THEME = Object.freeze({ purple: '#4d35c8', purpleLight: '#f0edff', ink: '#202633', muted: '#687180', border: '#dfe4ee', card: '#f5f7fb', white: '#ffffff', warning: '#8a5a00', warningFill: '#fff7e5', blue: '#3980d8' });
const reportDisplayValue = (value, fallback = 'Unavailable') => value === null || value === undefined || value === '' ? fallback : String(value);

function reportSectionTitle(document, title, y, subtitle) {
  const width = REPORT_PAGE_LAYOUT.width - REPORT_PAGE_LAYOUT.margin * 2;
  document.fillColor(REPORT_THEME.ink).fontSize(16).font('Helvetica-Bold').text(title, REPORT_PAGE_LAYOUT.margin, y, { width, lineBreak: false });
  if (subtitle) document.fillColor(REPORT_THEME.muted).fontSize(9).font('Helvetica').text(subtitle, REPORT_PAGE_LAYOUT.margin, y + 23, { width, lineBreak: false });
}

function reportPanel(document, x, y, width, height, fill = REPORT_THEME.white) {
  document.roundedRect(x, y, width, height, 8).fillAndStroke(fill, REPORT_THEME.border);
}

function reportKpi(document, x, y, width, height, label, value, status) {
  const unavailable = status === 'UNAVAILABLE' || value === null || value === undefined;
  document.roundedRect(x, y, width, height, 7).fillAndStroke(REPORT_THEME.card, REPORT_THEME.border);
  document.fillColor(REPORT_THEME.muted).fontSize(8).font('Helvetica-Bold').text(label.toUpperCase(), x + 12, y + 12, { width: width - 24, lineBreak: false });
  document.fillColor(unavailable ? REPORT_THEME.muted : REPORT_THEME.ink).fontSize(18).font('Helvetica-Bold').text(unavailable ? 'Unavailable' : String(value), x + 12, y + 32, { width: width - 24, lineBreak: false });
  if (unavailable) document.fillColor(REPORT_THEME.muted).fontSize(7).font('Helvetica').text('Provider data not available', x + 12, y + height - 15, { width: width - 24, lineBreak: false });
}

function reportHeader(document, report, businessName, locationName, compact = false) {
  const width = REPORT_PAGE_LAYOUT.width - REPORT_PAGE_LAYOUT.margin * 2;
  const top = compact ? 32 : 42;
  document.fillColor(REPORT_THEME.purple).fontSize(compact ? 14 : 24).font('Helvetica-Bold').text('TechnovaHub Business', REPORT_PAGE_LAYOUT.margin, top, { width, lineBreak: false });
  document.fillColor(REPORT_THEME.ink).fontSize(compact ? 10 : 17).font('Helvetica-Bold').text('Monthly Google Business Profile Report', REPORT_PAGE_LAYOUT.margin, top + (compact ? 20 : 32), { width, lineBreak: false });
  document.fillColor(REPORT_THEME.muted).fontSize(9).font('Helvetica').text(`${reportDisplayValue(businessName, 'Business name unavailable')}  |  ${reportDisplayValue(locationName, 'Location unavailable')}`, REPORT_PAGE_LAYOUT.margin, top + (compact ? 37 : 58), { width, lineBreak: false });
  document.fillColor(REPORT_THEME.muted).fontSize(9).text(`${reportDisplayValue(report.month)}  |  ${reportDisplayValue(report.coverageStart)} to ${reportDisplayValue(report.coverageEnd)}  |  ${reportDisplayValue(report.timezone)}`, REPORT_PAGE_LAYOUT.margin, top + (compact ? 51 : 75), { width, lineBreak: false });
  document.strokeColor(REPORT_THEME.border).lineWidth(1).moveTo(REPORT_PAGE_LAYOUT.margin, top + (compact ? 68 : 94)).lineTo(REPORT_PAGE_LAYOUT.width - REPORT_PAGE_LAYOUT.margin, top + (compact ? 68 : 94)).stroke();
  return top + (compact ? 86 : 112);
}

function reportNewPage(document, report, businessName, locationName) {
  document.addPage({ size: 'A4', margin: REPORT_PAGE_LAYOUT.margin });
  return reportHeader(document, report, businessName, locationName, true);
}

function reportFooters(document, report) {
  const range = document.bufferedPageRange();
  for (let page = range.start; page < range.start + range.count; page += 1) {
    document.switchToPage(page);
    document.strokeColor(REPORT_THEME.border).lineWidth(0.7).moveTo(REPORT_PAGE_LAYOUT.margin, REPORT_PAGE_LAYOUT.footerY - 8).lineTo(REPORT_PAGE_LAYOUT.width - REPORT_PAGE_LAYOUT.margin, REPORT_PAGE_LAYOUT.footerY - 8).stroke();
    document.fillColor(REPORT_THEME.muted).fontSize(8).font('Helvetica').text(`TechnovaHub Business  |  ${reportDisplayValue(report.month)}`, REPORT_PAGE_LAYOUT.margin, REPORT_PAGE_LAYOUT.footerY, { width: 300, lineBreak: false });
    document.text(`Page ${page - range.start + 1} of ${range.count}`, REPORT_PAGE_LAYOUT.width - REPORT_PAGE_LAYOUT.margin - 110, REPORT_PAGE_LAYOUT.footerY, { width: 110, align: 'right', lineBreak: false });
  }
}

function reportMetricCards(report) {
  const metrics = report.metrics ?? {}; const statuses = report.metricStatus ?? {};
  return [['Search impressions', metrics.impressions, statuses.impressions], ['Maps impressions', metrics.mapsImpressions, statuses.mapsImpressions], ['Website clicks', metrics.websiteClicks, statuses.websiteClicks], ['Call clicks', metrics.calls, statuses.calls], ['Direction requests', metrics.directionRequests, statuses.directionRequests], ['Messaging clicks', metrics.messagingClicks, statuses.messagingClicks]];
}

function reportSummaryLines(report) {
  const metrics = report.metrics ?? {};
  const available = reportMetricCards(report).filter(([, value, status]) => status !== 'UNAVAILABLE' && value !== null && value !== undefined).length;
  const lines = [`${available} of 6 Google performance metrics are available for this reporting period.`];
  if (typeof metrics.newReviews === 'number') lines.push(`${metrics.newReviews} new review${metrics.newReviews === 1 ? '' : 's'} were stored for the period.`);
  if (typeof metrics.newEnquiries === 'number') lines.push(`${metrics.newEnquiries} new enquir${metrics.newEnquiries === 1 ? 'y' : 'ies'} were recorded for the period.`);
  if (report.previousComparison && Object.keys(report.previousComparison).length) lines.push(`A comparison with the previous month is available for ${Object.keys(report.previousComparison).length} metric${Object.keys(report.previousComparison).length === 1 ? '' : 's'}.`);
  return lines;
}

function reportTrendPoints(report) {
  const points = new Map();
  for (const item of Array.isArray(report.performanceSeries) ? report.performanceSeries : []) {
    const metric = String(item.metric ?? ''); const target = metric.includes('SEARCH') ? 'search' : metric.includes('MAPS') ? 'maps' : null;
    if (!target) continue;
    for (const point of item.values ?? []) {
      if (!point?.date) continue;
      const row = points.get(point.date) ?? { search: null, maps: null };
      if (typeof point.value === 'number') row[target] = row[target] === null ? point.value : row[target] + point.value;
      points.set(point.date, row);
    }
  }
  return [...points.entries()].sort(([left], [right]) => left.localeCompare(right));
}

function reportTrendChart(document, report, y) {
  const x = REPORT_PAGE_LAYOUT.margin; const width = REPORT_PAGE_LAYOUT.width - REPORT_PAGE_LAYOUT.margin * 2; const height = 430;
  reportPanel(document, x, y, width, height);
  document.fillColor(REPORT_THEME.ink).fontSize(15).font('Helvetica-Bold').text('Daily Search and Maps performance', x + 18, y + 18, { width: width - 36, lineBreak: false });
  document.fillColor(REPORT_THEME.muted).fontSize(8).font('Helvetica').text('Daily values returned by Google. Missing days remain unplotted and are not converted to zero.', x + 18, y + 40, { width: width - 36, lineBreak: false });
  const legendY = y + 66;
  document.fillColor(REPORT_THEME.purple).circle(x + 22, legendY + 4, 4).fill(); document.fillColor(REPORT_THEME.muted).fontSize(8).text('Search impressions', x + 32, legendY, { lineBreak: false });
  document.fillColor(REPORT_THEME.blue).circle(x + 146, legendY + 4, 4).fill(); document.fillColor(REPORT_THEME.muted).text('Maps impressions', x + 156, legendY, { lineBreak: false });
  const ordered = reportTrendPoints(report); const plotX = x + 48; const plotY = y + 104; const plotW = width - 76; const plotH = 246;
  document.strokeColor(REPORT_THEME.border).lineWidth(0.8).moveTo(plotX, plotY).lineTo(plotX, plotY + plotH).lineTo(plotX + plotW, plotY + plotH).stroke();
  if (!ordered.length) { document.fillColor(REPORT_THEME.muted).fontSize(10).text('Daily trend unavailable.', plotX, plotY + plotH / 2, { width: plotW, align: 'center' }); return y + height; }
  const numericValues = ordered.flatMap(([, row]) => [row.search, row.maps]).filter((value) => typeof value === 'number'); const max = Math.max(1, ...numericValues); const yTicks = [0, max / 2, max];
  for (const tick of yTicks) { const tickY = plotY + plotH - (tick / max) * plotH; document.strokeColor('#edf0f5').lineWidth(0.6).moveTo(plotX, tickY).lineTo(plotX + plotW, tickY).stroke(); document.fillColor(REPORT_THEME.muted).fontSize(7).text(String(Math.round(tick)), x + 8, tickY - 4, { width: 32, align: 'right', lineBreak: false }); }
  const xFor = (index) => plotX + (ordered.length === 1 ? plotW / 2 : (index / (ordered.length - 1)) * plotW); const yFor = (value) => plotY + plotH - (value / max) * plotH;
  const drawLine = (key, color) => { let open = false; document.strokeColor(color).lineWidth(1.8); ordered.forEach(([, row], index) => { const value = row[key]; if (typeof value !== 'number') { open = false; return; } const px = xFor(index); const py = yFor(value); if (!open) document.moveTo(px, py); else document.lineTo(px, py); open = true; }); document.stroke(); ordered.forEach(([, row], index) => { if (typeof row[key] === 'number') document.circle(xFor(index), yFor(row[key]), 2.4).fill(color); }); };
  drawLine('search', REPORT_THEME.purple); drawLine('maps', REPORT_THEME.blue);
  const labelIndexes = [...new Set([0, Math.floor((ordered.length - 1) / 2), ordered.length - 1])]; for (const index of labelIndexes) document.fillColor(REPORT_THEME.muted).fontSize(7).text(ordered[index][0], xFor(index) - 32, plotY + plotH + 9, { width: 64, align: 'center', lineBreak: false });
  return y + height;
}

function reportKeywordValue(item) { if (item?.value !== null && item?.value !== undefined) return String(item.value); if (item?.threshold !== null && item?.threshold !== undefined) return `< ${item.threshold}`; return 'Unavailable'; }

function reportKeywordPage(document, report, keywords, businessName, locationName) {
  let y = reportNewPage(document, report, businessName, locationName); reportSectionTitle(document, 'Search keywords', y, 'Search terms and volumes reported by Google for this location and period.'); y += 56;
  if (report.dataSource?.googleKeywords === 'PARTIAL' || report.unavailableReasons?.googleKeywords) { reportPanel(document, REPORT_PAGE_LAYOUT.margin, y, REPORT_PAGE_LAYOUT.width - REPORT_PAGE_LAYOUT.margin * 2, 42, REPORT_THEME.warningFill); document.fillColor(REPORT_THEME.warning).fontSize(8).font('Helvetica-Bold').text(report.dataSource?.googleKeywords === 'PARTIAL' ? 'Keyword coverage incomplete' : 'Keyword data unavailable', REPORT_PAGE_LAYOUT.margin + 12, y + 10, { lineBreak: false }); document.fillColor(REPORT_THEME.warning).fontSize(8).font('Helvetica').text(report.dataSource?.googleKeywords === 'PARTIAL' ? 'Only the pages retrieved before the safety limit are shown.' : 'Google keyword data could not be retrieved for this report.', REPORT_PAGE_LAYOUT.margin + 12, y + 24, { width: REPORT_PAGE_LAYOUT.width - REPORT_PAGE_LAYOUT.margin * 2 - 24, lineBreak: false }); y += 56; }
  const x = REPORT_PAGE_LAYOUT.margin; const width = REPORT_PAGE_LAYOUT.width - REPORT_PAGE_LAYOUT.margin * 2; const rowHeight = 22; const headerHeight = 26;
  const tableHeader = (headerY) => { document.rect(x, headerY, width, headerHeight).fill(REPORT_THEME.purple); document.fillColor(REPORT_THEME.white).fontSize(8).font('Helvetica-Bold').text('Search term', x + 10, headerY + 9, { width: 320, lineBreak: false }); document.text('Search volume', x + 340, headerY + 9, { width: 100, align: 'right', lineBreak: false }); document.text('Source', x + 450, headerY + 9, { width: 50, align: 'right', lineBreak: false }); };
  tableHeader(y); y += headerHeight;
  if (!keywords.length) { document.fillColor(REPORT_THEME.muted).fontSize(9).font('Helvetica').text('No keyword rows were returned for this period.', x + 10, y + 14, { width: width - 20 }); return; }
  let rowIndex = 0;
  for (const item of keywords) {
    if (y + rowHeight > REPORT_PAGE_LAYOUT.contentBottom) { y = reportNewPage(document, report, businessName, locationName); reportSectionTitle(document, 'Search keywords (continued)', y, 'Search terms and volumes reported by Google for this location and period.'); y += 56; tableHeader(y); y += headerHeight; rowIndex = 0; }
    document.rect(x, y, width, rowHeight).fill(rowIndex % 2 === 0 ? REPORT_THEME.card : REPORT_THEME.white); document.fillColor(REPORT_THEME.ink).fontSize(8).font('Helvetica').text(reportDisplayValue(item?.keyword), x + 10, y + 7, { width: 320, ellipsis: true, lineBreak: false }); document.fillColor(item?.value === null || item?.value === undefined ? REPORT_THEME.muted : REPORT_THEME.ink).text(reportKeywordValue(item), x + 340, y + 7, { width: 100, align: 'right', lineBreak: false }); document.fillColor(REPORT_THEME.muted).fontSize(7).text(item?.value === null || item?.value === undefined ? 'Threshold' : 'Google', x + 450, y + 7, { width: 50, align: 'right', lineBreak: false }); y += rowHeight; rowIndex += 1;
  }
}

function reportCoverageLines(report) { const lines = [`Daily metric coverage: ${report.performanceCoverage?.complete === true ? 'Complete' : report.performanceCoverage?.complete === false ? 'Incomplete; missing days remain unavailable' : 'Not available'}.`]; if (report.dataSource?.googleKeywords === 'PARTIAL') lines.push('Keyword coverage is incomplete because the pagination safety limit was reached.'); else if (report.unavailableReasons?.googleKeywords) lines.push('Keyword coverage is unavailable because Google did not return usable data.'); if (report.unavailableReasons && Object.keys(report.unavailableReasons).length) lines.push('Unavailable metrics are shown as unavailable and are never treated as zero.'); if (report.previousComparison && Object.keys(report.previousComparison).length) { const count = Object.keys(report.previousComparison).length; lines.push(`Previous-month comparison includes ${count} numeric metric${count === 1 ? '' : 's'}.`); } return lines; }

export function buildMonthlyReportPdf({ report = {}, businessName = '', locationName = '', keywords = [], generatedAt = new Date() }) {
  const document = new PDFDocument({ margin: REPORT_PAGE_LAYOUT.margin, size: 'A4', compress: false, bufferPages: true }); const chunks = []; document.on('data', (chunk) => chunks.push(chunk)); const completed = new Promise((resolve, reject) => { document.on('end', () => resolve(Buffer.concat(chunks))); document.on('error', reject); });
  const firstBottom = reportHeader(document, report, businessName, locationName, false); reportSectionTitle(document, 'Executive summary', firstBottom + 14, 'A factual overview of the selected location and reporting period.'); reportPanel(document, REPORT_PAGE_LAYOUT.margin, firstBottom + 48, REPORT_PAGE_LAYOUT.width - REPORT_PAGE_LAYOUT.margin * 2, 76, REPORT_THEME.purpleLight); reportSummaryLines(report).forEach((line, index) => document.fillColor(REPORT_THEME.ink).fontSize(9).font(index === 0 ? 'Helvetica-Bold' : 'Helvetica').text(line, REPORT_PAGE_LAYOUT.margin + 16, firstBottom + 64 + index * 16, { width: REPORT_PAGE_LAYOUT.width - REPORT_PAGE_LAYOUT.margin * 2 - 32, lineBreak: false }));
  const kpiY = firstBottom + 154; reportSectionTitle(document, 'KPI overview', kpiY, 'Google Business Profile performance metrics.'); const cards = reportMetricCards(report); const cardWidth = 157; const cardHeight = 74; const gap = 10; const cardXs = [REPORT_PAGE_LAYOUT.margin, REPORT_PAGE_LAYOUT.margin + cardWidth + gap, REPORT_PAGE_LAYOUT.margin + (cardWidth + gap) * 2]; cards.forEach(([label, value, status], index) => reportKpi(document, cardXs[index % 3], kpiY + 46 + Math.floor(index / 3) * (cardHeight + 12), cardWidth, cardHeight, label, value, status));
  const glanceY = kpiY + 46 + 2 * (cardHeight + 12) + 16; reportPanel(document, REPORT_PAGE_LAYOUT.margin, glanceY, REPORT_PAGE_LAYOUT.width - REPORT_PAGE_LAYOUT.margin * 2, 74); document.fillColor(REPORT_THEME.ink).fontSize(10).font('Helvetica-Bold').text('Report at a glance', REPORT_PAGE_LAYOUT.margin + 14, glanceY + 14, { lineBreak: false }); document.fillColor(REPORT_THEME.muted).fontSize(8).font('Helvetica').text(`Data sources: Google Performance API and stored workspace activity. Generated ${new Date(generatedAt).toISOString()}.`, REPORT_PAGE_LAYOUT.margin + 14, glanceY + 34, { width: REPORT_PAGE_LAYOUT.width - REPORT_PAGE_LAYOUT.margin * 2 - 28 });
  reportTrendChart(document, report, reportNewPage(document, report, businessName, locationName) + 14); const keywordRows = Array.isArray(keywords) && keywords.length ? keywords : (Array.isArray(report.keywords) ? report.keywords : []); reportKeywordPage(document, report, keywordRows, businessName, locationName);
  const activityY = reportNewPage(document, report, businessName, locationName) + 14; reportSectionTitle(document, 'Google Posts activity', activityY, 'Internal publication-operation counts for this workspace and location; these are not Google post engagement metrics.'); const posts = report.postOperations; [['Published', posts?.published], ['Failed', posts?.failed], ['Scheduled', posts?.scheduled]].forEach(([label, value], index) => reportKpi(document, cardXs[index], activityY + 58, cardWidth, 74, label, value, posts ? 'AVAILABLE' : 'UNAVAILABLE')); reportPanel(document, REPORT_PAGE_LAYOUT.margin, activityY + 164, REPORT_PAGE_LAYOUT.width - REPORT_PAGE_LAYOUT.margin * 2, 190, REPORT_THEME.card); document.fillColor(REPORT_THEME.ink).fontSize(13).font('Helvetica-Bold').text('Coverage and limitations', REPORT_PAGE_LAYOUT.margin + 16, activityY + 182, { lineBreak: false }); reportCoverageLines(report).forEach((line, index) => document.fillColor(REPORT_THEME.muted).fontSize(9).font('Helvetica').text(`- ${line}`, REPORT_PAGE_LAYOUT.margin + 18, activityY + 212 + index * 22, { width: REPORT_PAGE_LAYOUT.width - REPORT_PAGE_LAYOUT.margin * 2 - 36 })); document.fillColor(REPORT_THEME.muted).fontSize(8).text(`Reporting period: ${reportDisplayValue(report.coverageStart)} to ${reportDisplayValue(report.coverageEnd)} (${reportDisplayValue(report.timezone)}).`, REPORT_PAGE_LAYOUT.margin + 16, activityY + 326, { width: REPORT_PAGE_LAYOUT.width - REPORT_PAGE_LAYOUT.margin * 2 - 32 });
  reportFooters(document, report); document.end(); return completed;
}

export function readResendConfig(env = process.env) {
  const apiKey = String(env.RESEND_API_KEY ?? '').trim(); const fromEmail = normalizeRecipientEmail(env.RESEND_FROM_EMAIL); const fromName = String(env.RESEND_FROM_NAME ?? 'TechnovaHub').trim().slice(0, 120);
  if (!apiKey || !fromEmail || !fromName) return null;
  return { apiKey, fromEmail, fromName };
}

export function resendIdempotencyKey(baseKey, payload) {
  if (!baseKey) return undefined;
  const fingerprint = createHash('sha256').update(typeof payload === 'string' ? payload : JSON.stringify(payload)).digest('hex').slice(0, 32);
  return `${String(baseKey)}:${fingerprint}`;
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
  const safeBusinessName = escapeHtml(businessName || 'Business'); const safeLocationName = escapeHtml(locationName); const requestBody = JSON.stringify({ from: `${config.fromName} <${config.fromEmail}>`, to: [to], subject: `${businessName || 'Business'} — ${report.month} Google Business Profile report`, html: `<p>Hello,</p><p>Your monthly Google Business Profile report for <strong>${safeBusinessName}</strong>${safeLocationName ? ` (${safeLocationName})` : ''} is attached.</p><p>Unavailable metrics are labelled as unavailable and are not treated as zero.</p>`, attachments: [{ filename: `technovahub-report-${report.month}.pdf`, content: pdf.toString('base64') }] }); const providerIdempotencyKey = resendIdempotencyKey(idempotencyKey, requestBody); const response = await fetchImpl('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json', ...(providerIdempotencyKey ? { 'Idempotency-Key': providerIdempotencyKey } : {}) }, body: requestBody });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.id) { const error = Object.assign(new Error(String(body.message ?? 'Resend rejected the report email.').slice(0, 240)), { code: response.status === 429 ? 'resend_rate_limited' : 'resend_rejected', status: response.status, retryable: response.status >= 500 || response.status === 429 }); throw error; }
  return { messageId: body.id };
}

async function postCounts(operationModel, scope, period) {
  if (typeof operationModel.aggregate !== 'function') return null;
  const { start, end } = reportDateBounds(period); const rows = await operationModel.aggregate([{ $match: { ...scope, $or: [{ status: 'PUBLISHED', publishedAt: { $gte: start, $lt: end } }, { status: 'FAILED', updatedAt: { $gte: start, $lt: end } }, { status: { $in: ['SCHEDULED', 'QUEUED'] }, scheduledAt: { $gte: start, $lt: end } }] } }, { $group: { _id: '$status', count: { $sum: 1 } } }]); const result = { published: 0, failed: 0, scheduled: 0 }; for (const row of rows ?? []) { if (row._id === 'PUBLISHED') result.published += Number(row.count) || 0; else if (row._id === 'FAILED') result.failed += Number(row.count) || 0; else if (['SCHEDULED', 'QUEUED'].includes(row._id)) result.scheduled += Number(row.count) || 0; } return result;
}

export function createMonthlyAnalyticsReportService(dependencies = {}) {
  const reportModel = dependencies.reportModel ?? ClientReport; const settingsModel = dependencies.settingsModel ?? MonthlyReportSettings; const linkModel = dependencies.linkModel ?? GoogleLocationLink; const businessModel = dependencies.businessModel ?? Business; const reviewModel = dependencies.reviewModel ?? GoogleReview; const operationModel = dependencies.operationModel ?? GooglePostPublicationOperation; const enquiryModel = dependencies.enquiryModel ?? CustomerEnquiry; const performanceClient = dependencies.performanceClient ?? googlePerformanceClient; const connectionService = dependencies.connectionService; const fetchImpl = dependencies.fetchImpl ?? globalThis.fetch; const resendConfig = dependencies.resendConfig ?? readResendConfig(); const logger = dependencies.logger ?? console;
  async function generateAndDeliver({ workspaceId, accountId, locationId, connectionId, userId, month, force = false, deliver = true, manualForceSend = false, now = new Date(), requestId }) {
    manualForceSend = manualForceSend && developmentForceResendEnabled();
    const diagnostic = { requestId: requestId || null, workspaceId: String(workspaceId), locationId: String(locationId), connectionId: String(connectionId), month: month || null, deliver, manualForceSend };
    logger.info?.('Monthly report delivery started', { ...diagnostic, stage: 'start' });
    const settings = await settingsModel.findOne({ workspace: workspaceId }).lean(); const timezone = settings?.timezone || DEFAULT_REPORT_TIMEZONE; const period = reportPeriod(month || previousCompletedMonth(timezone, now), timezone, now); if (!force && !settings?.enabled) { logger.info?.('Monthly report delivery skipped', { ...diagnostic, stage: 'settings', reasonCode: 'monthly_reports_disabled' }); return { status: 'SKIPPED', reasonCode: 'monthly_reports_disabled', month: period.month }; }
    const recipient = normalizeRecipientEmail(settings?.recipientEmail); const scope = { workspace: workspaceId, googleConnection: connectionId, accountId: String(accountId), locationId: String(locationId) }; const reportFilter = { workspace: workspaceId, month: period.month, locationId: String(locationId) }; const baseIdempotencyKey = `${workspaceId}:${locationId}:${period.month}:${MONTHLY_REPORT_TYPE}`; const idempotencyKey = manualForceSend ? `${baseIdempotencyKey}:manual:${randomUUID()}` : baseIdempotencyKey; const existing = await reportModel.findOne(reportFilter).lean(); if (deliver && existing?.deliveryStatus === 'SENT' && existing.resendMessageId && !manualForceSend) { logger.info?.('Monthly report delivery skipped', { ...diagnostic, stage: 'deduplication', reasonCode: 'report_already_sent', reportId: String(existing._id) }); return { status: 'ALREADY_SENT', reasonCode: 'report_already_sent', reportId: existing._id, month: period.month, report: existing }; } const nowDate = new Date(now); const leaseUntil = new Date(nowDate.getTime() + 30 * 60 * 1000); if (existing && ['PROCESSING', 'SENDING'].includes(existing.deliveryStatus) && existing.deliveryLeaseUntil && new Date(existing.deliveryLeaseUntil) > nowDate) { logger.info?.('Monthly report delivery deferred', { ...diagnostic, stage: 'deduplication', reasonCode: 'delivery_in_progress', reportId: String(existing._id) }); return { status: 'PROCESSING', reasonCode: 'delivery_in_progress', reportId: existing._id, month: period.month }; }
    const link = await linkModel.findOne({ workspace: workspaceId, googleConnection: connectionId, accountResource: `accounts/${accountId}`, locationResource: `accounts/${accountId}/locations/${locationId}`, status: 'linked' }).lean(); if (!link) { logger.warn?.('Monthly report delivery skipped', { ...diagnostic, stage: 'location_lookup', reasonCode: 'location_not_linked' }); return { status: 'SKIPPED', reasonCode: 'location_not_linked', month: period.month }; }
    const claimFilter = { ...reportFilter, $or: [{ deliveryStatus: { $nin: ['PROCESSING', 'SENDING', 'SENT'] } }, { deliveryLeaseUntil: { $lte: nowDate } }, { deliveryLeaseUntil: { $exists: false } }, ...(manualForceSend ? [{ deliveryStatus: 'SENT' }] : [])] }; let claimed; try { claimed = await reportModel.findOneAndUpdate(claimFilter, { $set: { workspace: workspaceId, month: period.month, locationId: String(locationId), accountId: String(accountId), googleConnection: connectionId, idempotencyKey, reportType: MONTHLY_REPORT_TYPE, deliveryStatus: 'PROCESSING', deliveryLeaseUntil: leaseUntil }, $setOnInsert: { metrics: {}, createdBy: userId || link.linkedBy } }, { upsert: true, new: true, setDefaultsOnInsert: true }).lean(); } catch (error) { if (error?.code === 11000) return { status: 'PROCESSING', reasonCode: 'delivery_claim_race', month: period.month }; throw error; } if (!claimed) return { status: 'PROCESSING', reasonCode: 'delivery_claimed_elsewhere', reportId: existing?._id, month: period.month };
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
    logger.info?.('Monthly report data prepared', { ...diagnostic, stage: 'report_data', reportId: String(claimed._id), recipientConfigured: Boolean(recipient), performanceAvailable: Boolean(performance), keywordCount: keywords.length, postOperationsAvailable: Boolean(postOperations) }); const deliveryStatus = deliver ? (recipient ? 'PROCESSING' : 'SKIPPED') : 'NOT_REQUESTED';
    const saved = await reportModel.findOneAndUpdate({ _id: claimed._id }, { $set: { ...report, deliveryStatus, deliveryLeaseUntil: deliver && recipient ? leaseUntil : undefined }, $setOnInsert: { createdBy: userId || link.linkedBy } }, { upsert: false, new: true, setDefaultsOnInsert: true }).lean();
    if (!deliver) { await reportModel.updateOne({ _id: claimed._id, deliveryStatus: 'NOT_REQUESTED' }, { $unset: { deliveryLeaseUntil: 1, deliveryError: 1 } }); return { status: 'GENERATED', reportId: claimed._id, month: period.month, report: saved ?? report }; }
    if (!recipient) { logger.warn?.('Monthly report delivery skipped', { ...diagnostic, stage: 'recipient_validation', reasonCode: 'report_recipient_missing', reportId: String(claimed._id), recipientConfigured: false }); await reportModel.updateOne({ _id: claimed._id }, { $set: { deliveryStatus: 'SKIPPED', deliveryError: 'No valid monthly report recipient is configured.' }, $unset: { deliveryLeaseUntil: 1 } }); return { status: 'SKIPPED', reasonCode: 'report_recipient_missing', reportId: claimed._id, month: period.month, report: saved ?? report }; }
    let pdf;
    try { logger.info?.('Monthly report PDF generation started', { ...diagnostic, stage: 'pdf_generation', reportId: String(claimed._id) }); pdf = await buildMonthlyReportPdf({ report: saved ?? report, businessName: business?.businessName, locationName, keywords }); logger.info?.('Monthly report PDF generation completed', { ...diagnostic, stage: 'pdf_generation', reportId: String(claimed._id), bytes: pdf?.length ?? 0 }); }
    catch (error) { logger.warn?.('Monthly report delivery failed', { ...diagnostic, stage: 'pdf_generation', reportId: String(claimed._id), providerCode: 'pdf_generation_failed' }); await reportModel.updateOne({ _id: claimed._id, deliveryStatus: 'PROCESSING' }, { $set: { deliveryStatus: 'FAILED', deliveryError: safeError(error) }, $unset: { deliveryLeaseUntil: 1 } }).catch(() => {}); throw error; }
    const sending = await reportModel.findOneAndUpdate({ _id: claimed._id, deliveryStatus: 'PROCESSING', deliveryLeaseUntil: { $gt: new Date() } }, { $set: { pdfData: pdf, deliveryStatus: 'SENDING', deliveryLeaseUntil: new Date(Date.now() + 30 * 60 * 1000) }, $inc: { deliveryAttempts: 1 } }, { new: true }).lean(); if (!sending) return { status: 'PROCESSING', reasonCode: 'delivery_claim_lost', reportId: claimed._id, month: period.month };
    try { logger.info?.('Monthly report Resend request started', { ...diagnostic, stage: 'resend_request', reportId: String(claimed._id), recipientConfigured: Boolean(recipient), resendConfigured: Boolean(resendConfig) }); const sent = await sendReportEmail({ config: resendConfig, recipientEmail: recipient, businessName: business?.businessName || 'Business', locationName, report: saved ?? report, pdf, fetchImpl, idempotencyKey }); await reportModel.updateOne({ _id: claimed._id, deliveryStatus: 'SENDING' }, { $set: { deliveryStatus: 'SENT', resendMessageId: sent.messageId, sentAt: new Date(), deliveryError: undefined }, $unset: { deliveryLeaseUntil: 1 } }); logger.info?.('Monthly report delivery completed', { ...diagnostic, stage: 'completed', status: 'SENT', reportId: String(claimed._id) }); return { status: 'SENT', reportId: claimed._id, messageId: sent.messageId, month: period.month }; } catch (error) { const status = error?.retryable ? 'UNCERTAIN' : 'FAILED'; await reportModel.updateOne({ _id: claimed._id, deliveryStatus: 'SENDING' }, { $set: { deliveryStatus: status, deliveryError: safeError(error) }, $unset: { deliveryLeaseUntil: 1 } }); logger.warn?.('Monthly report delivery failed', { ...diagnostic, stage: 'resend_request', status, reportId: String(claimed._id), providerCode: String(error?.code || 'delivery_failed').slice(0, 80), providerStatus: error?.status ?? null }); if (error?.retryable) error.reportId = claimed._id; throw error; }
  }
  async function generateReport(input) { return generateAndDeliver({ ...input, force: true, deliver: false }); }
  async function retryReport({ reportId, workspaceId, userId }) { const report = await reportModel.findOne({ _id: reportId, workspace: workspaceId }).lean(); if (!report) return { status: 'NOT_FOUND', reasonCode: 'report_not_found' }; return generateAndDeliver({ workspaceId, accountId: report.accountId, locationId: report.locationId, connectionId: report.googleConnection, userId, month: report.month, force: true }); }
  return { generateAndDeliver, generateReport, retryReport };
}

export const monthlyReportModels = { ClientReport, MonthlyReportSettings, GoogleLocationLink, Business, GoogleReview, CustomerEnquiry, GooglePostPublicationOperation };
