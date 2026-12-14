import { hasLinkedGoogleLocation } from '../middleware/tenantMiddleware.js';
import { isGoogleId, pagination, sendConnectionError } from './googleDirectoryController.js';
import { googlePerformanceClient } from '../services/googlePerformanceClient.js';
import mongoose from 'mongoose';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import GooglePostPublicationOperation from '../models/GooglePostPublicationOperation.js';
import GooglePostAutomationSettings from '../models/GooglePostAutomationSettings.js';
import { assertTimezone, localWallTimeToUtc } from '../services/postTimezone.js';
import { ConnectionResolutionError, resolveWorkspaceConnection } from '../services/googleConnectionResolver.js';

export const supportedMetrics = new Set(['WEBSITE_CLICKS', 'CALL_CLICKS', 'BUSINESS_DIRECTION_REQUESTS', 'MESSAGING_CLICKS', 'BUSINESS_IMPRESSIONS_DESKTOP_MAPS', 'BUSINESS_IMPRESSIONS_DESKTOP_SEARCH', 'BUSINESS_IMPRESSIONS_MOBILE_MAPS', 'BUSINESS_IMPRESSIONS_MOBILE_SEARCH', 'BUSINESS_BOOKINGS', 'BUSINESS_FOOD_MENU_CLICKS']);
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
function todayInTimezone(timezone, now = new Date()) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  } catch {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  }
}
export function validateAnalyticsDates(query, timezone = 'UTC', now = new Date()) {
  const { startDate, endDate } = query;
  if (!datePattern.test(startDate ?? '') || !datePattern.test(endDate ?? '')) return null;
  const start = new Date(`${startDate}T00:00:00Z`); const end = new Date(`${endDate}T00:00:00Z`);
  const validCalendar = (value, date) => date.toISOString().slice(0, 10) === value;
  const selectedToday = todayInTimezone(timezone, now);
  if (Number.isNaN(start.valueOf()) || Number.isNaN(end.valueOf()) || !validCalendar(startDate, start) || !validCalendar(endDate, end) || start > end || endDate > selectedToday || (end - start) > 550 * 86400000) return null;
  return { startDate, endDate };
}
const dates = validateAnalyticsDates;
function validDateShape(query) {
  const { startDate, endDate } = query;
  if (!datePattern.test(startDate ?? '') || !datePattern.test(endDate ?? '')) return false;
  const start = new Date(`${startDate}T00:00:00Z`); const end = new Date(`${endDate}T00:00:00Z`);
  const canonical = (value, date) => !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
  return canonical(startDate, start) && canonical(endDate, end) && start <= end && (end - start) <= 550 * 86400000;
}
function errorResponse(res, error, pageToken) {
  const status = error?.response?.status;
  const reason = error?.response?.data?.error?.status ?? error?.response?.data?.error?.details?.find?.((detail) => detail?.reason)?.reason;
  const code = error?.code ?? error?.response?.data?.code;
  if (status) console.warn('Google analytics provider request failed', { status, reason: reason ?? 'unknown' });
  if (code === 'analytics_unexpected_response') return res.status(502).json({ error: 'Google returned an incomplete analytics response. Try again later.', code });
  if (status === 403 && reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT') return res.status(403).json({ error: 'Reconnect Google and grant the Business Profile permission required for analytics.', code: 'analytics_permission_required' });
  if (status === 403) return res.status(403).json({ error: 'Google denied analytics access for this location.', code: 'analytics_access_denied' });
  if (status === 404) return res.status(404).json({ error: 'Google analytics are not available for this location.', code: 'analytics_unavailable' });
  if (status === 429) return res.status(429).json({ error: 'Google analytics rate limit reached. Try again later.', code: 'analytics_rate_limited' });
  if (status === 400 && pageToken) return res.status(400).json({ error: 'Google rejected this page token. Reload keywords from the first page.', code: 'invalid_analytics_page_token' });
  if (status === 400) return res.status(422).json({ error: 'Google rejected the analytics request. Check the selected date range and available metrics.', code: 'invalid_analytics_request' });
  return res.status(502).json({ error: 'Google analytics are temporarily unavailable. Try again later.', code: 'analytics_unavailable' });
}
function normalizeMetricValue(value, hasValue) {
  if (!hasValue) return 0;
  if (value === null) return null;
  const raw = value && typeof value === 'object' ? value.value : value;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string' && raw.trim() && Number.isFinite(Number(raw))) return Number(raw);
  return null;
}
function normalizeDatedValue(value) {
  const date = value?.date ? `${value.date.year}-${String(value.date.month).padStart(2, '0')}-${String(value.date.day).padStart(2, '0')}` : null;
  return { date, value: normalizeMetricValue(value?.value, Object.prototype.hasOwnProperty.call(value ?? {}, 'value')) };
}
function deduplicateValues(values) {
  const byDate = new Map();
  for (const value of values) {
    if (!value.date) continue;
    // Google normally returns one point per day. If a provider response contains
    // duplicates, the last value in the response is the deterministic winner;
    // importantly, it is counted only once.
    byDate.set(value.date, value);
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}
export function normalizeSeries(data, requestedMetric) {
  if (data?.timeSeries?.datedValues && requestedMetric) {
    return [{ metric: requestedMetric, values: deduplicateValues(data.timeSeries.datedValues.map(normalizeDatedValue)) }];
  }
  const groups = data?.multiDailyMetricTimeSeries ?? data?.dailyMetricTimeSeries ?? [];
  const list = Array.isArray(groups) ? groups.flatMap((group) => group.dailyMetricTimeSeries ?? group) : [];
  const grouped = new Map();
  for (const item of list) {
    if (!item?.dailyMetric || !Array.isArray(item.timeSeries?.datedValues)) continue;
    const current = grouped.get(item.dailyMetric) ?? [];
    current.push(...item.timeSeries.datedValues.map(normalizeDatedValue));
    grouped.set(item.dailyMetric, current);
  }
  return [...grouped.entries()].map(([metric, values]) => ({ metric, values: deduplicateValues(values) }));
}
function dateKeys(startDate, endDate) {
  const start = new Date(`${startDate}T00:00:00Z`); const end = new Date(`${endDate}T00:00:00Z`); const result = [];
  for (let cursor = start; cursor <= end; cursor.setUTCDate(cursor.getUTCDate() + 1)) result.push(cursor.toISOString().slice(0, 10));
  return result;
}
export function analyticsCoverage(series, range) {
  const expected = dateKeys(range.startDate, range.endDate);
  const metrics = series.map((item) => {
    const observed = new Set((item.values ?? []).map((value) => value.date).filter(Boolean));
    const missingDates = expected.filter((date) => !observed.has(date));
    return { metric: item.metric, expectedDays: expected.length, observedDays: observed.size, missingDates, complete: missingDates.length === 0 };
  });
  return { expectedDays: expected.length, metrics, complete: metrics.length ? metrics.every((item) => item.complete) : null };
}
function validTimezone(value) {
  try { return assertTimezone(value || 'UTC'); } catch { return 'UTC'; }
}
async function configuredTimezone(req, selectedConnection, accountId, locationId) {
  let timezone = validTimezone(req.query.timezone);
  if (mongoose.connection.readyState !== 1 || typeof GooglePostAutomationSettings.findOne !== 'function') return timezone;
  try {
    const settings = await GooglePostAutomationSettings.findOne({
      workspace: req.tenant.businessId,
      googleConnection: selectedConnection?.connectionId ?? req.query.connectionId,
      accountId,
      locationId,
    }).select('timezone').lean();
    return validTimezone(settings?.timezone || timezone);
  } catch (error) {
    console.warn('Analytics timezone lookup unavailable', { errorName: error?.name, code: error?.code ?? 'analytics_timezone_unavailable' });
    return timezone;
  }
}
async function publicationCounts(operationModel, scope, range, timezone = 'UTC') {
  if (!scope.workspace || !scope.googleConnection || typeof operationModel.aggregate !== 'function') return null;
  const objectId = (value) => mongoose.isObjectIdOrHexString(value) ? new mongoose.Types.ObjectId(String(value)) : value;
  const scopedIds = { ...scope, workspace: objectId(scope.workspace), googleConnection: objectId(scope.googleConnection) };
  let start;
  let end;
  try {
    start = localWallTimeToUtc(`${range.startDate}T00:00:00`, timezone);
    const endDate = new Date(`${range.endDate}T00:00:00.000Z`);
    endDate.setUTCDate(endDate.getUTCDate() + 1);
    const nextDate = endDate.toISOString().slice(0, 10);
    end = localWallTimeToUtc(`${nextDate}T00:00:00`, timezone);
  } catch {
    start = new Date(`${range.startDate}T00:00:00.000Z`);
    end = new Date(`${range.endDate}T00:00:00.000Z`);
    end.setUTCDate(end.getUTCDate() + 1);
  }
  const inRange = (field) => ({ [field]: { $gte: start, $lt: end } });
  const pipeline = [
    { $match: { ...scopedIds, $or: [
      { status: { $in: ['SCHEDULED', 'QUEUED'] }, ...inRange('scheduledAt') },
      { status: 'PUBLISHED', $or: [inRange('publishedAt'), { publishedAt: { $exists: false }, ...inRange('updatedAt') }] },
      { status: { $in: ['PUBLISHING', 'FAILED', 'BLOCKED', 'UNCERTAIN', 'RECONCILIATION_PENDING'] }, ...inRange('updatedAt') },
    ] } },
    { $group: { _id: '$status', count: { $sum: 1 } } },
  ];
  const rows = await operationModel.aggregate(pipeline);
  const counts = { scheduled: 0, publishing: 0, published: 0, failed: 0, blocked: 0, uncertain: 0, reconciliationPending: 0 };
  const keys = { SCHEDULED: 'scheduled', QUEUED: 'scheduled', PUBLISHING: 'publishing', PUBLISHED: 'published', FAILED: 'failed', BLOCKED: 'blocked', UNCERTAIN: 'uncertain', RECONCILIATION_PENDING: 'reconciliationPending' };
  for (const row of rows ?? []) if (keys[row._id]) counts[keys[row._id]] += Number(row.count) || 0;
  return counts;
}
export function createGoogleAnalyticsController(connection, client = googlePerformanceClient, operationModel = GooglePostPublicationOperation) {
  const execute = (operation) => async (req, res) => {
    const { accountId, locationId } = req.query;
    if (![accountId, locationId].every(isGoogleId)) return res.status(400).json({ error: 'Choose a valid Google account and location.' });
    const metric = req.query.metric;
    if (operation === 'series' && (!supportedMetrics.has(metric) || typeof metric !== 'string')) return res.status(400).json({ error: 'Choose a supported analytics metric.' });
    const page = operation === 'keywords' ? pagination(req.query, 100) : null;
    if (operation === 'keywords' && !page) return res.status(400).json({ error: 'Use a page size from 1 to 100 and a valid page token.' });
    if (!validDateShape(req.query)) return res.status(400).json({ error: 'Use valid dates in YYYY-MM-DD format, with an end date no later than today in the selected business timezone and a supported range.' });
    let selectedConnection;
    if (req.user.activeWorkspace && mongoose.connection.readyState === 1) {
      try {
        selectedConnection = await resolveWorkspaceConnection({ userId: req.user._id, workspaceId: req.user.activeWorkspace, connectionId: req.query.connectionId });
      } catch (error) {
        if (error instanceof ConnectionResolutionError) return res.status(error.status).json({ error: error.message, code: error.code });
        throw error;
      }
      const link = await GoogleLocationLink.findOne({ workspace: req.tenant.businessId, locationResource: `accounts/${accountId}/locations/${locationId}`, status: 'linked' }).select('googleConnection').lean();
      if (!link || String(link.googleConnection) !== String(selectedConnection.connectionId)) return res.status(409).json({ error: 'The selected Google connection is not linked to this location.', code: 'connection_location_mismatch' });
    }
    if (!await hasLinkedGoogleLocation(req.tenant.businessId, req.user._id, accountId, locationId)) return res.status(409).json({ error: 'A business owner must link this Google location first.', code: 'location_not_linked' });
    const timezone = await configuredTimezone(req, selectedConnection, accountId, locationId);
    const range = dates(req.query, timezone); if (!range) return res.status(400).json({ error: 'Use valid dates in YYYY-MM-DD format, with an end date no later than today in the selected business timezone and a supported range.' });
    const location = `locations/${locationId}`;
    const result = await connection.withAccessToken(req.user._id, async (token) => {
      if (operation !== 'overview') return operation === 'series'
        ? client.series(token, location, metric, range.startDate, range.endDate)
        : client.keywords(token, location, range.startDate, range.endDate, page);
      const responses = [];
      try {
        responses.push(await client.multi(token, location, [...supportedMetrics], range.startDate, range.endDate));
      } catch (error) {
        if (error?.response?.status !== 400) throw error;
        const fallback = await Promise.allSettled([...supportedMetrics].map((requestedMetric) =>
          client.multi(token, location, [requestedMetric], range.startDate, range.endDate)));
        for (const result of fallback) {
          if (result.status === 'fulfilled') responses.push(result.value);
          else if (result.reason?.response?.status !== 400) throw result.reason;
        }
      }
      const multiDailyMetricTimeSeries = responses.flatMap((item) => {
        if (!item || !Array.isArray(item.multiDailyMetricTimeSeries)) throw Object.assign(new Error('Google returned an incomplete analytics response.'), { code: 'analytics_unexpected_response' });
        return item.multiDailyMetricTimeSeries;
      });
      return { multiDailyMetricTimeSeries };
    }, selectedConnection ? { workspace: selectedConnection.workspaceId, connectionId: selectedConnection.connectionId } : {});
    if (result.connectionStatus) return sendConnectionError(res, result.connectionStatus);
    if ('providerError' in result) return errorResponse(res, result.providerError, page?.pageToken);
    if (operation === 'keywords') {
      const data = result.data ?? {}; if (!Array.isArray(data.searchKeywordsCounts)) return errorResponse(res, Object.assign(new Error('Google returned an incomplete analytics response.'), { code: 'analytics_unexpected_response' }));
      return res.json({ keywords: data.searchKeywordsCounts.map((item) => ({ keyword: item.searchKeyword ?? null, value: item.insightsValue?.value ?? null, threshold: item.insightsValue?.threshold ?? null })), nextPageToken: data.nextPageToken || null, range });
    }
    if (operation === 'series' && (!result.data || !result.data.timeSeries || !Array.isArray(result.data.timeSeries.datedValues))) return errorResponse(res, Object.assign(new Error('Google returned an incomplete analytics response.'), { code: 'analytics_unexpected_response' }));
    const series = normalizeSeries(result.data, operation === 'series' ? metric : undefined);
    const posts = operation === 'overview' ? await publicationCounts(operationModel, {
      workspace: req.tenant.businessId,
      googleConnection: selectedConnection?.connectionId ?? req.query.connectionId,
      accountId,
      locationId,
    }, range, timezone) : undefined;
    return res.json({ range, series, coverage: analyticsCoverage(series, range), availableMetrics: [...new Set(series.map((item) => item.metric))], ...(operation === 'overview' ? { postOperations: posts } : {}) });
  };
  return { overview: execute('overview'), timeseries: execute('series'), keywords: execute('keywords') };
}
