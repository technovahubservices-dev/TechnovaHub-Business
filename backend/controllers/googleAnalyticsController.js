import { hasLinkedGoogleLocation } from '../middleware/tenantMiddleware.js';
import { isGoogleId, pagination, sendConnectionError } from './googleDirectoryController.js';
import { googlePerformanceClient } from '../services/googlePerformanceClient.js';
import mongoose from 'mongoose';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import { ConnectionResolutionError, resolveWorkspaceConnection } from '../services/googleConnectionResolver.js';

export const supportedMetrics = new Set(['WEBSITE_CLICKS', 'CALL_CLICKS', 'BUSINESS_DIRECTION_REQUESTS', 'MESSAGING_CLICKS', 'BUSINESS_IMPRESSIONS_DESKTOP_MAPS', 'BUSINESS_IMPRESSIONS_DESKTOP_SEARCH', 'BUSINESS_IMPRESSIONS_MOBILE_MAPS', 'BUSINESS_IMPRESSIONS_MOBILE_SEARCH', 'BUSINESS_BOOKINGS', 'BUSINESS_FOOD_MENU_CLICKS']);
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
function dates(query) {
  const { startDate, endDate } = query;
  if (!datePattern.test(startDate ?? '') || !datePattern.test(endDate ?? '')) return null;
  const start = new Date(`${startDate}T00:00:00Z`); const end = new Date(`${endDate}T00:00:00Z`); const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const validCalendar = (value, date) => date.toISOString().slice(0, 10) === value;
  if (Number.isNaN(start.valueOf()) || Number.isNaN(end.valueOf()) || !validCalendar(startDate, start) || !validCalendar(endDate, end) || start > end || end > today || (end - start) > 550 * 86400000) return null;
  return { startDate, endDate };
}
function errorResponse(res, error, pageToken) {
  const status = error?.response?.status;
  const reason = error?.response?.data?.error?.status ?? error?.response?.data?.error?.details?.find?.((detail) => detail?.reason)?.reason;
  if (status) console.warn('Google analytics provider request failed', { status, reason: reason ?? 'unknown' });
  if (status === 403) return res.status(403).json({ error: 'Google denied analytics access for this location.' });
  if (status === 404) return res.status(404).json({ error: 'Google analytics are not available for this location.' });
  if (status === 429) return res.status(429).json({ error: 'Google analytics rate limit reached. Try again later.' });
  if (status === 400) return res.status(422).json({ error: 'Google rejected the analytics request. Check the selected date range and available metrics.', code: 'invalid_analytics_request' });
  if (status === 400 && pageToken) return res.status(400).json({ error: 'Google rejected this page token. Reload keywords from the first page.' });
  return res.status(502).json({ error: 'Google analytics are temporarily unavailable. Try again later.' });
}
function normalizeSeries(data, requestedMetric) {
  if (data?.timeSeries?.datedValues && requestedMetric) {
    return [{ metric: requestedMetric, values: data.timeSeries.datedValues.map((v) => ({ date: v.date ? `${v.date.year}-${String(v.date.month).padStart(2, '0')}-${String(v.date.day).padStart(2, '0')}` : null, value: v.value?.value ?? null })).filter((v) => v.date) }];
  }
  const groups = data?.multiDailyMetricTimeSeries ?? data?.dailyMetricTimeSeries ?? [];
  const list = Array.isArray(groups) ? groups.flatMap((group) => group.dailyMetricTimeSeries ?? group) : [];
  return list.filter((item) => item?.dailyMetric && Array.isArray(item.timeSeries?.datedValues)).map((item) => ({ metric: item.dailyMetric, values: item.timeSeries.datedValues.map((v) => ({ date: v.date ? `${v.date.year}-${String(v.date.month).padStart(2, '0')}-${String(v.date.day).padStart(2, '0')}` : null, value: v.value?.value ?? null })).filter((v) => v.date) }));
}
export function createGoogleAnalyticsController(connection, client = googlePerformanceClient) {
  const execute = (operation) => async (req, res) => {
    const { accountId, locationId } = req.query;
    if (![accountId, locationId].every(isGoogleId)) return res.status(400).json({ error: 'Choose a valid Google account and location.' });
    const range = dates(req.query); if (!range) return res.status(400).json({ error: 'Use valid dates in YYYY-MM-DD format, with an end date no later than today and a supported range.' });
    const metric = req.query.metric;
    if (operation === 'series' && (!supportedMetrics.has(metric) || typeof metric !== 'string')) return res.status(400).json({ error: 'Choose a supported analytics metric.' });
    const page = operation === 'keywords' ? pagination(req.query, 100) : null;
    if (operation === 'keywords' && !page) return res.status(400).json({ error: 'Use a page size from 1 to 100 and a valid page token.' });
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
    const location = `locations/${locationId}`;
    const result = await connection.withAccessToken(req.user._id, async (token) => {
      if (operation !== 'overview') return operation === 'series'
        ? client.series(token, location, metric, range.startDate, range.endDate)
        : client.keywords(token, location, range.startDate, range.endDate, page);
      const responses = [];
      for (const requestedMetric of supportedMetrics) {
        try {
          responses.push(await client.multi(token, location, [requestedMetric], range.startDate, range.endDate));
        } catch (error) {
          if (error?.response?.status !== 400) throw error;
        }
      }
      return { multiDailyMetricTimeSeries: responses.flatMap((item) => item?.multiDailyMetricTimeSeries ?? []) };
    }, selectedConnection ? { workspace: selectedConnection.workspaceId, connectionId: selectedConnection.connectionId } : {});
    if (result.connectionStatus) return sendConnectionError(res, result.connectionStatus);
    if ('providerError' in result) return errorResponse(res, result.providerError, page?.pageToken);
    if (operation === 'keywords') {
      const data = result.data ?? {}; if (!Array.isArray(data.searchKeywordsCounts)) return errorResponse(res, null);
      return res.json({ keywords: data.searchKeywordsCounts.map((item) => ({ keyword: item.searchKeyword ?? null, value: item.insightsValue?.value ?? null, threshold: item.insightsValue?.threshold ?? null })), nextPageToken: data.nextPageToken || null, range });
    }
    const series = normalizeSeries(result.data, operation === 'series' ? metric : undefined);
    return res.json({ range, series, availableMetrics: [...new Set(series.map((item) => item.metric))] });
  };
  return { overview: execute('overview'), timeseries: execute('series'), keywords: execute('keywords') };
}
