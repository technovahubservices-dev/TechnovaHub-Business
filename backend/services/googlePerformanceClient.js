import { authorization } from './googleBusinessProfileClient.js';

const base = 'https://businessprofileperformance.googleapis.com/v1/';
function dateParts(date, prefix) {
  const [year, month, day] = date.split('-').map(Number);
  return { [`${prefix}.year`]: year, [`${prefix}.month`]: month, [`${prefix}.day`]: day };
}
function monthParts(date, prefix) {
  const [year, month] = date.split('-').map(Number);
  return { [`${prefix}.year`]: year, [`${prefix}.month`]: month };
}
function malformedResponse(kind) {
  return Object.assign(new Error('Google returned an incomplete analytics response.'), { code: 'analytics_unexpected_response', analyticsResponseKind: kind });
}
export function validatePerformanceResponse(data, kind) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw malformedResponse(kind);
  if (kind === 'multi' && !Array.isArray(data.multiDailyMetricTimeSeries)) throw malformedResponse(kind);
  if (kind === 'series' && (!data.timeSeries || !Array.isArray(data.timeSeries.datedValues))) throw malformedResponse(kind);
  if (kind === 'keywords') {
    const allowedKeys = new Set(['searchKeywordsCounts', 'nextPageToken']);
    if (Object.keys(data).some((key) => !allowedKeys.has(key))) throw malformedResponse(kind);
    if (data.nextPageToken !== undefined && data.nextPageToken !== null && typeof data.nextPageToken !== 'string') throw malformedResponse(kind);
    // The repeated searchKeywordsCounts field is optional in Google's JSON
    // representation. Protobuf JSON omits an empty repeated field, so a
    // response of {} (or one containing only nextPageToken) is a valid empty
    // keyword page, not an incomplete response. Normalize that documented
    // omission for the controller while continuing to reject wrong types and
    // unexpected fields.
    if (data.searchKeywordsCounts === undefined) return { ...data, searchKeywordsCounts: [] };
    if (!Array.isArray(data.searchKeywordsCounts)) throw malformedResponse(kind);
    for (const item of data.searchKeywordsCounts) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw malformedResponse(kind);
      if (item.searchKeyword !== undefined && typeof item.searchKeyword !== 'string') throw malformedResponse(kind);
      if (item.insightsValue !== undefined && item.insightsValue !== null && (typeof item.insightsValue !== 'object' || Array.isArray(item.insightsValue))) throw malformedResponse(kind);
      const insights = item.insightsValue;
      if (insights && insights.value !== undefined && insights.threshold !== undefined) throw malformedResponse(kind);
      if (insights && insights.value !== undefined && typeof insights.value !== 'string') throw malformedResponse(kind);
      if (insights && insights.threshold !== undefined && typeof insights.threshold !== 'string') throw malformedResponse(kind);
    }
  }
  return data;
}
function request(token, url, params, diagnostic, kind) {
  return authorization(token).request({ url: base + url, method: 'GET', params, timeout: 10_000, retry: false, redirect: 'error' }).then(({ data }) => validatePerformanceResponse(data, kind)).catch((error) => {
    const provider = error?.response?.data?.error;
    console.warn('Google Performance API request failed', {
      endpoint: diagnostic.endpoint, metric: diagnostic.metric ?? null, status: error?.response?.status ?? null,
      googleStatus: provider?.status ?? null, message: provider?.message ?? null,
      details: Array.isArray(provider?.details) ? provider.details.slice(0, 5).map((detail) => ({
        type: detail?.['@type'] ?? null, reason: detail?.reason ?? null,
        fieldViolations: Array.isArray(detail?.fieldViolations) ? detail.fieldViolations.slice(0, 5).map((item) => ({ field: item?.field ?? null, description: item?.description ?? null })) : undefined,
      })) : [],
      range: diagnostic.range,
    });
    throw error;
  });
}
export const googlePerformanceClient = {
  multi: (token, location, metrics, startDate, endDate) => request(token, `${location}:fetchMultiDailyMetricsTimeSeries`, { dailyMetrics: metrics, ...dateParts(startDate, 'dailyRange.start_date'), ...dateParts(endDate, 'dailyRange.end_date') }, { endpoint: 'fetchMultiDailyMetricsTimeSeries', metric: metrics.join(','), range: { startDate, endDate } }, 'multi'),
  series: (token, location, metric, startDate, endDate) => request(token, `${location}:getDailyMetricsTimeSeries`, { dailyMetric: metric, ...dateParts(startDate, 'dailyRange.start_date'), ...dateParts(endDate, 'dailyRange.end_date') }, { endpoint: 'getDailyMetricsTimeSeries', metric, range: { startDate, endDate } }, 'series'),
  keywords: (token, location, startDate, endDate, page) => request(token, `${location}/searchkeywords/impressions/monthly`, { ...monthParts(startDate, 'monthlyRange.start_month'), ...monthParts(endDate, 'monthlyRange.end_month'), pageSize: page.pageSize, pageToken: page.pageToken }, { endpoint: 'searchkeywords.impressions.monthly.list', range: { startDate, endDate } }, 'keywords'),
};
