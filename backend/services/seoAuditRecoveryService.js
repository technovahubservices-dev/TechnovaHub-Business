import SeoAudit from '../models/SeoAudit.js';
import { enqueueSeoAudit } from './jobQueue.js';
import { safeSeoAuditFailure, seoAuditLeaseMs, seoAuditMaxExecutionAttempts } from './seoAuditJobService.js';

function staleFilter(audit, now, staleBefore) {
  const recoveryQueued = audit.status === 'QUEUED';
  return {
    _id: audit._id,
    workspace: audit.workspace,
    status: recoveryQueued ? 'QUEUED' : 'RUNNING',
    ...(recoveryQueued ? { errorCode: 'seo_audit_recovery_enqueue_failed' } : {}),
    ...(!recoveryQueued && audit.leaseId ? { leaseId: audit.leaseId } : {}),
    ...(!recoveryQueued ? {
      $or: audit.leaseUntil
        ? [{ leaseUntil: { $lte: now } }]
        : [{ leaseUntil: { $exists: false }, startedAt: { $lte: staleBefore } }, { leaseUntil: null, startedAt: { $lte: staleBefore } }],
    } : {}),
  };
}

function leanQuery(query) {
  return typeof query?.lean === 'function' ? query.lean() : query;
}

export async function recoverStaleSeoAudits({
  now = new Date(),
  model = SeoAudit,
  queue,
  enqueue = enqueueSeoAudit,
  staleAfterMs = seoAuditLeaseMs(),
  maxExecutionAttempts = seoAuditMaxExecutionAttempts(),
  limit = 50,
  logger = console,
} = {}) {
  if (!queue) return { status: 'SKIPPED', reasonCode: 'queue_unavailable', swept: 0, requeued: 0, failed: 0, cancelled: 0 };
  const staleBefore = new Date(now.getTime() - staleAfterMs);
  let query = model.find({
    $or: [
      {
        status: 'RUNNING',
        $or: [
          { leaseUntil: { $lte: now } },
          { leaseUntil: { $exists: false }, startedAt: { $lte: staleBefore } },
          { leaseUntil: null, startedAt: { $lte: staleBefore } },
        ],
      },
      { status: 'QUEUED', errorCode: 'seo_audit_recovery_enqueue_failed' },
    ],
  });
  if (typeof query.sort === 'function') query = query.sort('startedAt');
  if (typeof query.limit === 'function') query = query.limit(limit);
  const candidates = await leanQuery(query) || [];
  const result = { status: 'COMPLETED', swept: 0, requeued: 0, failed: 0, cancelled: 0, enqueueFailures: 0 };

  for (const audit of candidates) {
    const filter = staleFilter(audit, now, staleBefore);
    const executionAttempt = Number(audit.executionAttempt) || 0;
    if (audit.cancelRequested) {
      const cancelled = await leanQuery(model.findOneAndUpdate(filter, {
        $set: { status: 'CANCELLED', crawlStatus: 'CANCELLED', error: 'The SEO audit was cancelled before the worker recovered it.', errorCode: 'seo_audit_cancelled', completedAt: now, checkedAt: now },
        $unset: { leaseId: 1, leaseUntil: 1, heartbeatAt: 1 },
      }, { new: true }));
      if (cancelled) { result.cancelled += 1; result.swept += 1; }
      continue;
    }
    if (executionAttempt >= maxExecutionAttempts) {
      const failed = await leanQuery(model.findOneAndUpdate(filter, {
        $set: { status: 'FAILED', crawlStatus: 'FAILED', error: `The SEO audit worker lease expired after ${executionAttempt} execution attempts.`, errorCode: 'seo_audit_attempts_exhausted', completedAt: now, checkedAt: now },
        $unset: { leaseId: 1, leaseUntil: 1, heartbeatAt: 1 },
      }, { new: true }));
      if (failed) { result.failed += 1; result.swept += 1; }
      continue;
    }
    const queued = await leanQuery(model.findOneAndUpdate(filter, {
      $set: { status: 'QUEUED', crawlStatus: 'QUEUED', error: 'The previous SEO worker lease expired; the audit was safely requeued.', errorCode: 'seo_audit_worker_lease_expired' },
      $unset: { startedAt: 1, leaseId: 1, leaseUntil: 1, heartbeatAt: 1 },
    }, { new: true }));
    if (!queued) continue;
    result.swept += 1;
    try {
      const job = await enqueue({ auditId: audit._id, workspace: audit.workspace }, { queue, replaceTerminal: true });
      if (!job) throw Object.assign(new Error('The SEO audit recovery queue is unavailable.'), { code: 'seo_audit_queue_unavailable' });
      if (typeof model.updateOne === 'function') await model.updateOne({ _id: audit._id, workspace: audit.workspace, status: 'QUEUED' }, { $set: { jobId: String(job.id) } });
      result.requeued += 1;
    } catch (error) {
      result.enqueueFailures += 1;
      if (typeof model.updateOne === 'function') await model.updateOne({ _id: audit._id, workspace: audit.workspace, status: 'QUEUED' }, { $set: { error: 'The SEO audit was recovered but could not be placed back on the worker queue.', errorCode: 'seo_audit_recovery_enqueue_failed' } }).catch(() => {});
      logger.error?.('SEO audit recovery enqueue failed', { auditId: String(audit._id), workspace: String(audit.workspace), errorCode: error?.code, errorMessage: safeSeoAuditFailure(error) });
    }
  }
  if (result.swept) logger.warn?.('SEO audit stale recovery completed', result);
  return result;
}
