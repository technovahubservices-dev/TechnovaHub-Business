export function assertTimezone(timezone) {
  if (typeof timezone !== 'string' || !timezone.trim()) throw Object.assign(new Error('Invalid IANA timezone.'), { code: 'invalid_timezone', status: 400 });
  try {
    // Intl accepts IANA link names such as Asia/Kolkata even when ICU's
    // supportedValuesOf list exposes only the canonical Asia/Calcutta name.
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format();
  } catch {
    throw Object.assign(new Error('Invalid IANA timezone.'), { code: 'invalid_timezone', status: 400 });
  }
  return timezone;
}
export function localDateToUtc(date, timezone) {
  assertTimezone(timezone);
  if (typeof date === 'string' && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(date)) return localWallTimeToUtc(date, timezone);
  const value = new Date(date);
  if (Number.isNaN(value.getTime())) throw Object.assign(new Error('Invalid scheduled date.'), { code: 'invalid_schedule', status: 400 });
  return value;
}
export function localWallTimeToUtc(local, timezone) {
  assertTimezone(timezone); if (typeof local !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(local)) throw Object.assign(new Error('Invalid scheduled date.'), { code: 'invalid_schedule', status: 400 });
  const [datePart, timePart] = local.split('T'); const [y, mo, d] = datePart.split('-').map(Number); const [h, mi, sec = 0] = timePart.split(':').map(Number); const wall = Date.UTC(y, mo - 1, d, h, mi, sec); const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }); const matches = [];
  for (let offset = -14 * 60; offset <= 14 * 60; offset += 15) { const candidate = new Date(wall - offset * 60000); const parts = Object.fromEntries(formatter.formatToParts(candidate).filter((p) => p.type !== 'literal').map((p) => [p.type, Number(p.value)])); if (parts.year === y && parts.month === mo && parts.day === d && parts.hour % 24 === h && parts.minute === mi && parts.second === sec) matches.push(candidate); }
  if (matches.length !== 1) throw Object.assign(new Error(matches.length ? 'Ambiguous local date/time.' : 'Nonexistent local date/time.'), { code: matches.length ? 'ambiguous_local_time' : 'nonexistent_local_time', status: 400 }); return matches[0];
}
