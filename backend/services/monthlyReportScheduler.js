import GoogleLocationLink from '../models/GoogleLocationLink.js';
import MonthlyReportSettings from '../models/MonthlyReportSettings.js';
import { enqueueMonthlyAnalyticsReport } from './jobQueue.js';
import { previousCompletedMonth, DEFAULT_REPORT_TIMEZONE } from './monthlyAnalyticsReportService.js';

export async function enqueuePreviousMonthReports({ queue, linkModel = GoogleLocationLink, settingsModel = MonthlyReportSettings, now = new Date(), logger = console } = {}) {
  const links = await linkModel.find({ status: 'linked' }).select('workspace googleConnection accountResource locationResource').lean();
  const jobs = []; const failures = [];
  for (const link of links ?? []) {
    const account = /^accounts\/([^/]+)$/.exec(String(link.accountResource ?? ''))?.[1];
    const location = /^accounts\/[^/]+\/locations\/([^/]+)$/.exec(String(link.locationResource ?? ''))?.[1];
    if (!account || !location) { failures.push({ code: 'invalid_location_link' }); continue; }
    const settings = await settingsModel.findOne({ workspace: link.workspace }).select('enabled timezone').lean().catch((error) => { failures.push({ code: 'settings_lookup_failed', errorName: error?.name }); return null; });
    if (!settings?.enabled) continue;
    let month;
    try { month = previousCompletedMonth(settings.timezone || DEFAULT_REPORT_TIMEZONE, now); }
    catch (error) { failures.push({ workspace: String(link.workspace), locationId: location, code: 'invalid_report_timezone', errorName: error?.name }); logger.warn?.('Monthly report timezone is invalid', failures.at(-1)); continue; }
    try { const job = await enqueueMonthlyAnalyticsReport({ workspace: link.workspace, connectionId: link.googleConnection, accountId: account, locationId: location, month }, { queue }); if (job) jobs.push(job); }
    catch (error) { failures.push({ workspace: String(link.workspace), locationId: location, code: error?.code ?? 'monthly_report_enqueue_failed' }); logger.warn?.('Monthly report enqueue failed', failures.at(-1)); }
  }
  return { status: failures.length ? 'PARTIAL' : 'COMPLETED', jobs, failures, discovered: links?.length ?? 0 };
}

export function startMonthlyReportScheduler({ run = enqueuePreviousMonthReports, intervalMs = Number(process.env.MONTHLY_REPORT_INTERVAL_MS || 60 * 60 * 1000), logger = console } = {}) {
  let running = false;
  const execute = async () => { if (running) return { status: 'SKIPPED', reasonCode: 'monthly_report_scheduler_running' }; running = true; try { return await run(); } catch (error) { logger.warn?.('Monthly report scheduler failed', { errorName: error?.name, code: error?.code ?? 'monthly_report_scheduler_failed' }); return { status: 'FAILED', reasonCode: 'scheduler_failed' }; } finally { running = false; } };
  const timer = setInterval(() => { void execute(); }, Math.max(60_000, intervalMs)); timer.unref?.(); void execute();
  return { stop() { clearInterval(timer); }, run: execute };
}
