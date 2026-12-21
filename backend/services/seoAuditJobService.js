import { randomUUID } from 'node:crypto';
import SeoAudit from '../models/SeoAudit.js';
import { crawlPublicSite } from './seoCrawlerService.js';
import { analyzeCrawl } from './seoAuditAnalysisService.js';
import { closeSeoBrowser, getSeoBrowserDiagnostics, renderSeoPage } from './seoBrowserRenderer.js';
import { measurePageSpeed } from './seoPerformanceService.js';
import { processRuntimeDiagnostics } from './processStreamGuard.js';

const DEFAULT_EXECUTION_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_EXECUTION_ATTEMPTS = 3;
const MIN_EXECUTION_TIMEOUT_MS = 5_000;
const MAX_EXECUTION_TIMEOUT_MS = 15 * 60_000;
const MIN_LEASE_GRACE_MS = 30_000;

function boundedInteger(value, fallback, minimum, maximum) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(Math.max(Math.round(parsed), minimum), maximum) : fallback;
}

export function seoAuditExecutionTimeoutMs(value = process.env.SEO_AUDIT_EXECUTION_TIMEOUT_MS) {
  return boundedInteger(value, DEFAULT_EXECUTION_TIMEOUT_MS, MIN_EXECUTION_TIMEOUT_MS, MAX_EXECUTION_TIMEOUT_MS);
}

export function seoAuditMaxExecutionAttempts(value = process.env.SEO_AUDIT_MAX_EXECUTION_ATTEMPTS) {
  return boundedInteger(value, DEFAULT_MAX_EXECUTION_ATTEMPTS, 1, 10);
}

export function seoAuditLeaseMs(value = process.env.SEO_AUDIT_LEASE_MS) {
  const minimum = seoAuditExecutionTimeoutMs() + MIN_LEASE_GRACE_MS;
  return boundedInteger(value, minimum, minimum, MAX_EXECUTION_TIMEOUT_MS + 10 * 60_000);
}

export function seoAuditHeartbeatIntervalMs() {
  return Math.max(1_000, Math.floor(seoAuditLeaseMs() / 3));
}

export function seoAuditRecoveryIntervalMs(value = process.env.SEO_AUDIT_RECOVERY_INTERVAL_MS) {
  return boundedInteger(value, 30_000, 10_000, 5 * 60_000);
}

export const createSeoAuditLeaseId = () => `seo-audit-lease-${process.pid}-${randomUUID()}`;

export const safeSeoAuditFailure = (error) => String(error?.message || 'SEO audit failed')
  .replace(/https?:\/\/[^\s]+/gi, '[endpoint]')
  .replace(/bearer\s+[^\s]+/gi, 'Bearer [redacted]')
  .replace(/(?:api[_-]?key|token|secret|password)[=:]?[^\s]+/gi, '[redacted]')
  .replace(/(?:mongodb(?:\+srv)?|redis(?:s)?):\/\/[^\s]+/gi, '[connection-redacted]')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, 300);

const seoAuditIdentity = ({ auditId, workspace, attempt }) => ({
  auditId: String(auditId),
  workspace: String(workspace),
  attempt: Number(attempt) || 0,
});

const leaseError = (code, message) => Object.assign(new Error(message), { code, retryable: false });
const isLeaseLost = (error) => error?.code === 'seo_audit_lease_lost';

function timeoutError() {
  return Object.assign(new Error('The SEO audit exceeded its execution time limit.'), {
    code: 'seo_audit_execution_timeout',
    status: 408,
    retryable: false,
  });
}

async function runWithDeadline(task, remainingMs, abortController) {
  if (remainingMs <= 0) {
    abortController.abort(timeoutError());
    throw timeoutError();
  }
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = timeoutError();
      abortController.abort(error);
      reject(error);
    }, remainingMs);
  });
  try {
    return await Promise.race([task(), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function runSeoAuditWithDeadline(task, { deadline, executionTimeoutMs = seoAuditExecutionTimeoutMs(), abortController = new AbortController() } = {}) {
  const effectiveDeadline = Number.isFinite(Number(deadline)) ? Number(deadline) : Date.now() + Number(executionTimeoutMs);
  return runWithDeadline(() => task({ signal: abortController.signal, deadline: effectiveDeadline }), Math.max(0, effectiveDeadline - Date.now()), abortController);
}

export function completedSeoAuditFields(crawl, analysis) {
  const htmlPages = (crawl.pages || []).filter((page) => page.contentType?.includes('text/html') && page.status >= 200 && page.status < 400);
  const renderedPages = htmlPages.filter((page) => page.renderStatus === 'RENDERED').length;
  const failedRenderedPages = htmlPages.filter((page) => ['UNAVAILABLE', 'NOT_ENABLED', 'FAILED', 'TIME_LIMIT'].includes(page.renderStatus)).length;
  const renderStatus = htmlPages.length && renderedPages === htmlPages.length
    ? 'RENDERED'
    : renderedPages
      ? 'PARTIAL'
      : failedRenderedPages
        ? 'UNAVAILABLE'
        : 'INITIAL_HTML';
  return {
    status: 'COMPLETED',
    score: analysis.score,
    scoreBreakdown: analysis.scoreBreakdown,
    scoreVersion: analysis.scoreVersion || analysis.scoreBreakdown?.scoringVersion || '3.0.0',
    coverage: analysis.coverage || analysis.scoreBreakdown?.coverage || null,
    pagesCrawled: crawl.pages.length,
    crawlStatus: analysis.crawlStatus,
    crawlVersion: 3,
    robotsChecked: crawl.robotsChecked ?? null,
    robotsStatus: crawl.robotsStatus ?? null,
    sitemapStatus: crawl.sitemapStatus ?? null,
    sitemapUrlsDiscovered: crawl.sitemapUrlsDiscovered ?? null,
    httpsStatus: crawl.httpsStatus ?? null,
    limits: crawl.limits ?? null,
    brokenLinks: crawl.brokenLinks,
    externalLinks: crawl.externalLinks,
    brokenExternalLinks: crawl.brokenExternalLinks,
    renderStatus,
    performanceMeasurements: analysis.performanceMeasurements || null,
    pageFindings: analysis.pages,
    findings: analysis.findings,
    recommendations: analysis.recommendations,
    checkedAt: new Date(),
    completedAt: new Date(),
    error: null,
    errorCode: null,
  };
}

export async function executeSeoAudit({
  auditId,
  workspace,
  attempt = 0,
  model = SeoAudit,
  crawler = crawlPublicSite,
  renderer = renderSeoPage,
  performanceMeasurer = measurePageSpeed,
  leaseId = createSeoAuditLeaseId(),
  now = new Date(),
  executionTimeoutMs = seoAuditExecutionTimeoutMs(),
  maxExecutionAttempts = seoAuditMaxExecutionAttempts(),
} = {}) {
  const identity = seoAuditIdentity({ auditId, workspace, attempt });
  const startedAt = Date.now();
  const cpuStarted = process.cpuUsage();
  const auditRuntime = () => ({ ...processRuntimeDiagnostics(), auditCpuMs: (() => { const usage = process.cpuUsage(cpuStarted); return { userMs: Math.round(usage.user / 1000), systemMs: Math.round(usage.system / 1000) }; })() });
  const deadline = startedAt + executionTimeoutMs;
  const leaseUntil = new Date(now.getTime() + seoAuditLeaseMs());
  const staleBefore = new Date(now.getTime() - seoAuditLeaseMs());
  const abortController = new AbortController();
  let leaseLost = false;
  let heartbeatTimer;

  const claimFilter = {
    _id: auditId,
    workspace,
    cancelRequested: { $ne: true },
    $and: [
      {
        $or: [
          { status: 'QUEUED' },
          { status: 'RUNNING', $or: [{ leaseUntil: { $lte: now } }, { leaseUntil: { $exists: false }, startedAt: { $lte: staleBefore } }, { leaseUntil: null, startedAt: { $lte: staleBefore } }] },
        ],
      },
      { $or: [{ executionAttempt: { $lt: maxExecutionAttempts } }, { executionAttempt: { $exists: false } }] },
    ],
  };

  console.info('SEO audit claim attempt', { ...identity, leaseId });
  let audit;
  try {
    audit = await model.findOneAndUpdate(
      claimFilter,
      {
        $set: {
          status: 'RUNNING',
          startedAt: new Date(),
          heartbeatAt: new Date(),
          leaseUntil,
          leaseId,
          error: null,
          errorCode: null,
          progress: { pagesCrawled: 0, pagesDiscovered: 1, currentUrl: null, renderStatus: 'STARTING', updatedAt: new Date() },
        },
        $inc: { executionAttempt: 1 },
      },
      { new: true },
    ).lean();
  } catch (error) {
    console.error('SEO audit claim failed', { ...identity, leaseId, errorName: error?.name, errorCode: error?.code, errorMessage: safeSeoAuditFailure(error) });
    throw error;
  }
  if (!audit) {
    console.info('SEO audit claim skipped', { ...identity, leaseId, reasonCode: 'audit_not_claimable' });
    return { status: 'SKIPPED', reasonCode: 'audit_not_claimable' };
  }
  console.info('SEO audit claimed', { ...identity, leaseId, executionAttempt: audit.executionAttempt, url: audit.url });

  const assertLease = async () => {
    if (leaseLost) throw leaseError('seo_audit_lease_lost', 'The SEO audit lease is no longer owned by this worker.');
    if (abortController.signal.aborted) throw abortController.signal.reason || timeoutError();
    if (typeof model.findOne !== 'function') return;
    let current;
    try {
      const query = model.findOne({ _id: auditId, workspace, status: 'RUNNING', leaseId });
      const selected = typeof query?.select === 'function' ? query.select('cancelRequested leaseId') : query;
      current = await (typeof selected?.lean === 'function' ? selected.lean() : selected);
    } catch (error) {
      console.error('SEO audit lease check failed', { ...identity, leaseId, errorName: error?.name, errorCode: error?.code, errorMessage: safeSeoAuditFailure(error) });
      throw Object.assign(new Error('The SEO audit lease could not be verified.'), { code: 'seo_audit_lease_check_failed', retryable: true, cause: error });
    }
    if (!current) {
      leaseLost = true;
      throw leaseError('seo_audit_lease_lost', 'The SEO audit lease is no longer owned by this worker.');
    }
    if (current.cancelRequested) throw Object.assign(new Error('The SEO audit was cancelled.'), { code: 'seo_audit_cancelled', status: 499, retryable: false });
  };

  const heartbeat = async () => {
    if (leaseLost || typeof model.updateOne !== 'function') return;
    try {
      const result = await model.updateOne(
        { _id: auditId, workspace, status: 'RUNNING', leaseId },
        { $set: { heartbeatAt: new Date(), leaseUntil: new Date(Date.now() + seoAuditLeaseMs()) } },
      );
      if (result && result.matchedCount === 0) {
        leaseLost = true;
        console.warn('SEO audit lease lost', { ...identity, leaseId, reasonCode: 'lease_update_not_matched' });
      }
    } catch (error) {
      console.error('SEO audit heartbeat failed', { ...identity, leaseId, errorName: error?.name, errorCode: error?.code, errorMessage: safeSeoAuditFailure(error) });
    }
  };

  heartbeatTimer = setInterval(() => { void heartbeat(); }, seoAuditHeartbeatIntervalMs());
  heartbeatTimer.unref?.();

  try {
    const progress = async (value) => {
      await assertLease();
      const update = model.findOneAndUpdate(
        { _id: auditId, workspace, status: 'RUNNING', leaseId },
        { $set: { progress: { ...value, updatedAt: new Date() }, heartbeatAt: new Date(), leaseUntil: new Date(Date.now() + seoAuditLeaseMs()) } },
        { new: false },
      );
      let persisted;
      try { persisted = await update; }
      catch (error) {
        console.error('SEO audit progress persistence failed', { ...identity, leaseId, errorName: error?.name, errorCode: error?.code, errorMessage: safeSeoAuditFailure(error) });
        throw error;
      }
      if (persisted === null) {
        leaseLost = true;
        throw leaseError('seo_audit_lease_lost', 'The SEO audit lease was lost while saving progress.');
      }
      console.info('SEO audit progress', { ...identity, leaseId, pagesCrawled: value?.pagesCrawled ?? null, pagesDiscovered: value?.pagesDiscovered ?? null, renderStatus: value?.renderStatus ?? null });
    };
    const runBounded = (task) => runSeoAuditWithDeadline(task, { deadline, abortController });
    console.info('SEO audit crawl started', { ...identity, leaseId, executionTimeoutMs, startedAt: new Date(startedAt).toISOString(), deadlineAt: new Date(deadline).toISOString(), runtime: auditRuntime() });
    const crawl = await runBounded(() => crawler(audit.url, { ...(audit.limits || {}), renderer, onProgress: progress, signal: abortController.signal, deadline }));
    console.info('SEO audit crawl finished', { ...identity, leaseId, pagesCrawled: crawl.pages?.length ?? 0, brokenLinks: crawl.brokenLinks?.length ?? 0, elapsedMs: Date.now() - startedAt, runtime: auditRuntime() });
    await assertLease();
    const analysis = analyzeCrawl(crawl);
    if (!crawl.pages?.length || analysis.crawlStatus === 'FAILED') throw Object.assign(new Error('The website did not return a public HTML page.'), { status: 422, retryable: false });
    try {
      analysis.performanceMeasurements = await runBounded(() => performanceMeasurer({ url: crawl.startUrl, strategy: 'mobile', signal: abortController.signal }));
    } catch (error) {
      if (error?.code === 'seo_audit_execution_timeout') throw error;
      analysis.performanceMeasurements = { status: 'UNAVAILABLE', provider: 'Google PageSpeed Insights', reason: String(error?.message || 'PageSpeed request failed').slice(0, 240), measuredAt: new Date().toISOString() };
    }
    await assertLease();
    const fields = completedSeoAuditFields(crawl, analysis);
    const updated = await model.findOneAndUpdate(
      { _id: auditId, workspace, status: 'RUNNING', leaseId },
      { $set: fields, $unset: { leaseId: 1, leaseUntil: 1, heartbeatAt: 1 } },
      { new: true },
    ).lean();
    if (!updated) {
      leaseLost = true;
      console.warn('SEO audit completion skipped because lease was lost', { ...identity, leaseId, elapsedMs: Date.now() - startedAt });
      return { status: 'SKIPPED', reasonCode: 'seo_audit_lease_lost' };
    }
    console.info('SEO audit completed', { ...identity, leaseId, status: updated.status, pagesCrawled: updated.pagesCrawled, renderStatus: updated.renderStatus, elapsedMs: Date.now() - startedAt, runtime: auditRuntime() });
    return { status: 'COMPLETED', audit: updated };
  } catch (error) {
    if (isLeaseLost(error)) return { status: 'SKIPPED', reasonCode: error.code };
    const retryable = error?.retryable !== false && (Number(error?.status) === 408 || Number(error?.status) === 429 || Number(error?.status) >= 500 || ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED'].includes(error?.code));
    if (retryable && Number(attempt) < 1) {
      try {
        const returned = await model.findOneAndUpdate(
          { _id: auditId, workspace, status: 'RUNNING', leaseId },
          { $set: { status: 'QUEUED', crawlStatus: 'QUEUED', error: safeSeoAuditFailure(error), errorCode: error?.code || 'seo_audit_retryable_failure' }, $unset: { startedAt: 1, leaseId: 1, leaseUntil: 1, heartbeatAt: 1 } },
        );
        if (!returned) return { status: 'SKIPPED', reasonCode: 'seo_audit_lease_lost' };
        console.warn('SEO audit returned to queue for retry', { ...identity, leaseId, nextAttempt: Number(attempt) + 1, errorCode: error?.code, errorMessage: safeSeoAuditFailure(error), elapsedMs: Date.now() - startedAt });
      } catch (persistenceError) {
        console.error('SEO audit retry state persistence failed', { ...identity, leaseId, errorName: persistenceError?.name, errorCode: persistenceError?.code, errorMessage: safeSeoAuditFailure(persistenceError) });
        throw Object.assign(new Error('The SEO audit retry state could not be persisted.'), { code: 'seo_audit_terminal_persistence_failed', cause: persistenceError });
      }
      throw error;
    }
    const cancelled = error?.code === 'seo_audit_cancelled';
    let updated;
    try {
      updated = await model.findOneAndUpdate(
        { _id: auditId, workspace, status: 'RUNNING', leaseId },
        { $set: { status: cancelled ? 'CANCELLED' : 'FAILED', crawlStatus: cancelled ? 'CANCELLED' : 'FAILED', error: cancelled ? 'The SEO audit was cancelled.' : safeSeoAuditFailure(error), errorCode: cancelled ? 'seo_audit_cancelled' : (error?.code || 'seo_fetch_failed'), checkedAt: new Date(), completedAt: new Date() }, $unset: { leaseId: 1, leaseUntil: 1, heartbeatAt: 1 } },
        { new: true },
      ).lean();
    } catch (persistenceError) {
      console.error('SEO audit failure persistence threw', { ...identity, leaseId, errorName: persistenceError?.name, errorCode: persistenceError?.code, errorMessage: safeSeoAuditFailure(persistenceError) });
      throw Object.assign(new Error('The SEO audit terminal failure could not be persisted.'), { code: 'seo_audit_terminal_persistence_failed', cause: persistenceError });
    }
    if (!updated) {
      console.error('SEO audit failure persistence missed', { ...identity, leaseId, errorCode: error?.code || 'seo_fetch_failed', elapsedMs: Date.now() - startedAt });
      throw Object.assign(new Error('The SEO audit terminal failure did not match its active lease.'), { code: 'seo_audit_terminal_persistence_failed' });
    }
    console.error('SEO audit execution failed', { ...identity, leaseId, status: updated.status, errorName: error?.name, errorCode: error?.code, errorMessage: safeSeoAuditFailure(error), elapsedMs: Date.now() - startedAt, runtime: auditRuntime() });
    return { status: cancelled ? 'CANCELLED' : 'FAILED', reasonCode: error?.code || 'seo_fetch_failed', audit: updated };
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (renderer === renderSeoPage && getSeoBrowserDiagnostics().browserStarted) {
      await closeSeoBrowser({ timeoutMs: 3_000 });
      console.info('SEO audit browser lifecycle cleanup completed', { ...identity, elapsedMs: Date.now() - startedAt, runtime: auditRuntime() });
    }
  }
}
