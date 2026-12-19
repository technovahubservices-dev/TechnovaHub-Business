export const normalizePostOperationCounts = (value) => {
  if (!value || typeof value !== 'object') return null;
  return Object.fromEntries(['scheduled', 'publishing', 'published', 'failed', 'blocked', 'uncertain', 'reconciliationPending'].map((key) => [key, Number.isFinite(Number(value[key])) ? Number(value[key]) : 0]));
};

export function analyticsErrorMessage(error, fallback = 'Unable to load Google analytics.') {
  const code = error?.response?.data?.code ?? error?.code;
  if (code === 'analytics_permission_required') return 'Reconnect Google and grant the Business Profile analytics permission.';
  if (code === 'analytics_access_denied') return 'Google denied analytics access for this location.';
  if (code === 'connection_reconnect_required' || code === 'reauthorization_required') return 'The Google connection needs to be reauthorized.';
  if (code === 'analytics_rate_limited' || error?.response?.status === 429) return 'Google analytics rate limit reached. Try again later.';
  if (error?.response?.status >= 500) return 'Google analytics are temporarily unavailable. Try again later.';
  if (error?.response?.status === 404) return 'Analytics are not available for this location.';
  return error?.response?.data?.error || fallback;
}

function localDateParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  return Object.fromEntries(parts.filter(({ type }) => type !== 'literal').map(({ type, value }) => [type, value]));
}

export function dateInTimeZone(date = new Date(), timeZone = 'UTC') {
  try {
    const { year, month, day } = localDateParts(date, timeZone);
    return `${year}-${month}-${day}`;
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

export function rangeStartInTimeZone(days, timeZone = 'UTC', now = new Date()) {
  const current = dateInTimeZone(now, timeZone);
  const anchor = new Date(`${current}T12:00:00Z`);
  anchor.setUTCDate(anchor.getUTCDate() - Number(days) + 1);
  return anchor.toISOString().slice(0, 10);
}

export function analyticsRange(days, timeZone = 'UTC', now = new Date()) {
  return {
    startDate: rangeStartInTimeZone(days, timeZone, now),
    endDate: dateInTimeZone(now, timeZone),
  };
}

export const performanceMetricGroups = {
  search: ['BUSINESS_IMPRESSIONS_DESKTOP_SEARCH', 'BUSINESS_IMPRESSIONS_MOBILE_SEARCH'],
  maps: ['BUSINESS_IMPRESSIONS_DESKTOP_MAPS', 'BUSINESS_IMPRESSIONS_MOBILE_MAPS'],
};

export function analyticsChartRows(series = []) {
  const rows = new Map();
  series.forEach((item) => {
    const search = performanceMetricGroups.search.includes(item.metric);
    const maps = performanceMetricGroups.maps.includes(item.metric);
    if (!search && !maps) return;
    (item.values ?? []).forEach((value) => {
      if (!value?.date) return;
      const row = rows.get(value.date) ?? { date: value.date };
      if (typeof value.value === 'number' && Number.isFinite(value.value)) {
        if (search) row.search = (row.search ?? 0) + value.value;
        if (maps) row.maps = (row.maps ?? 0) + value.value;
      }
      rows.set(value.date, row);
    });
  });
  return [...rows.values()].sort((a, b) => a.date.localeCompare(b.date));
}

// Keep totals and charts on the same canonical daily points. A malformed
// provider response may repeat a metric/date; the last point is the
// deterministic winner and is counted once.
export function normalizeAnalyticsSeries(series = []) {
  const grouped = new Map();
  for (const item of Array.isArray(series) ? series : []) {
    if (!item?.metric) continue;
    const values = grouped.get(item.metric) ?? new Map();
    for (const value of Array.isArray(item.values) ? item.values : []) {
      if (!value?.date) continue;
      values.set(value.date, value);
    }
    grouped.set(item.metric, values);
  }
  return [...grouped.entries()].map(([metric, values]) => ({
    metric,
    values: [...values.values()].sort((a, b) => String(a.date).localeCompare(String(b.date))),
  }));
}
