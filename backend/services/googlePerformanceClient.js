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
  if (kind === 'keywords' && !Array.isArray(data.searchKeywordsCounts)) throw malformedResponse(kind);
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
