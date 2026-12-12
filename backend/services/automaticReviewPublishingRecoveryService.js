import AutomaticReviewPublishingOperation from '../models/AutomaticReviewPublishingOperation.js';
import { automaticPublishingExecutionJobId, automaticPublishingReconciliationJobId } from './jobQueue.js';

export const DEFAULT_MAX_RECONCILIATION_ATTEMPTS = 3;
export const RECONCILIATION_LEASE_MS = 5 * 60_000;

export function maxReconciliationAttempts(env = process.env) {
  const value = Number(env.AUTOMATIC_REVIEW_RECONCILIATION_MAX_ATTEMPTS ?? DEFAULT_MAX_RECONCILIATION_ATTEMPTS);
  return Number.isInteger(value) && value >= 1 && value <= 10 ? value : DEFAULT_MAX_RECONCILIATION_ATTEMPTS;
}

async function claimReconciliation(operation, maximum, now) {
  return AutomaticReviewPublishingOperation.findOneAndUpdate({
    _id: operation._id,
    workspace: operation.workspace,
    status: 'UNCERTAIN',
    $and: [
      { $or: [{ reconciliationAttemptCount: { $exists: false } }, { reconciliationAttemptCount: { $lt: maximum } }] },
      { $or: [{ reconciliationLeaseUntil: { $exists: false } }, { reconciliationLeaseUntil: { $lte: now } }] },
    ],
  }, {
    $inc: { reconciliationAttemptCount: 1 },
    $set: { lastReconciliationAt: now, reconciliationLeaseUntil: new Date(now.getTime() + RECONCILIATION_LEASE_MS), reconciliationReason: 'reconciliation_queued' },
  }, { returnDocument: 'after' }).lean();
}

async function markReconciliationExhausted(operation, maximum, now, logger) {
  const updated = await AutomaticReviewPublishingOperation.findOneAndUpdate({
    _id: operation._id,
    workspace: operation.workspace,
    status: 'UNCERTAIN',
    reconciliationAttemptCount: { $gte: maximum },
    $or: [{ reconciliationLeaseUntil: { $exists: false } }, { reconciliationLeaseUntil: { $lte: now } }],
  }, {
    $set: { reconciliationExhaustedAt: now, reconciliationReason: 'reconciliation_max_attempts_reached', errorCode: 'reconciliation_exhausted' },
    $unset: { reconciliationLeaseUntil: 1 },
  }, { returnDocument: 'after' }).lean();
  if (updated) logger.warn?.('Automatic review reconciliation budget exhausted', {
    operationId: String(operation._id), workspace: String(operation.workspace),
    reconciliationAttemptCount: updated.reconciliationAttemptCount, maxReconciliationAttempts: maximum,
    reasonCode: 'reconciliation_exhausted',
  });
  return updated;
}

// Recovery only re-enqueues durable operations. UNCERTAIN operations are read
// reconciliations; they are never sent directly back to Google for another write.
export async function recoverAutomaticReviewPublishingOperations({ queue, limit = 100, logger = console, maximumReconciliationAttempts = maxReconciliationAttempts() } = {}) {
  if (!queue) return { ready: 0, uncertain: 0, queued: 0, reconciliations: 0 };
  const expiredPublication = { status: 'RESERVED', attemptCount: { $gt: 0 }, reservationExpiresAt: { $lte: new Date() } };
  const candidates = await AutomaticReviewPublishingOperation.find({ $or: [{ status: { $in: ['READY', 'UNCERTAIN'] } }, expiredPublication] })
    .select('_id workspace status reservationToken attemptCount reconciliationAttemptCount reconciliationLeaseUntil').sort('updatedAt').limit(limit).lean();
  const operations = [];
  for (const candidate of candidates) {
    if (candidate.status !== 'RESERVED') {
      operations.push(candidate);
      continue;
    }
    // The worker may have stopped after sending the PUT. Fence the old lease
    // and allow only read-only reconciliation.
    const interrupted = await AutomaticReviewPublishingOperation.findOneAndUpdate({
      ...expiredPublication, _id: candidate._id, workspace: candidate.workspace, reservationToken: candidate.reservationToken,
    }, {
      $set: { status: 'UNCERTAIN', errorCode: 'publication_reservation_expired' },
      $unset: { reservationToken: 1, reservationExpiresAt: 1 },
    }, { returnDocument: 'after' }).lean();
    if (interrupted) operations.push(interrupted);
  }
  let queued = 0;
  let reconciliations = 0;
  let reconciliationExhausted = 0;
  for (const operation of operations) {
    if (operation.status === 'UNCERTAIN') {
      const jobId = automaticPublishingReconciliationJobId({ operationId: operation._id, workspace: operation.workspace });
      const existing = await queue.getJob(jobId);
      const state = await existing?.getState?.();
      if (existing && !['completed', 'failed'].includes(state)) continue;
      if (existing && state !== 'active') await existing.remove?.().catch(() => {});
      const claimed = await claimReconciliation(operation, maximumReconciliationAttempts, new Date());
      if (!claimed) {
        const current = await AutomaticReviewPublishingOperation.findOne({ _id: operation._id, workspace: operation.workspace, status: 'UNCERTAIN' }).select('reconciliationAttemptCount reconciliationLeaseUntil').lean();
        if (current && Number(current.reconciliationAttemptCount ?? 0) >= maximumReconciliationAttempts && (!current.reconciliationLeaseUntil || current.reconciliationLeaseUntil <= new Date())) reconciliationExhausted += Number(Boolean(await markReconciliationExhausted(operation, maximumReconciliationAttempts, new Date(), logger)));
        continue;
      }
      try {
        await queue.add('AUTOMATIC_REVIEW_PUBLISH_RECONCILE', { operationId: String(operation._id), workspace: String(operation.workspace) }, { jobId });
        reconciliations += 1;
      } catch (error) {
        await AutomaticReviewPublishingOperation.updateOne({ _id: operation._id, workspace: operation.workspace, status: 'UNCERTAIN', reconciliationLeaseUntil: claimed.reconciliationLeaseUntil }, { $inc: { reconciliationAttemptCount: -1 }, $unset: { reconciliationLeaseUntil: 1, lastReconciliationAt: 1 }, $set: { reconciliationReason: 'reconciliation_enqueue_failed' } }).catch(() => {});
        logger.warn?.('Automatic review reconciliation enqueue failed', { operationId: String(operation._id), workspace: String(operation.workspace), code: error?.code ?? 'reconciliation_enqueue_failed' });
      }
      continue;
    }
    const jobId = automaticPublishingExecutionJobId({ operationId: operation._id, workspace: operation.workspace, attempt: 0 });
    const existing = await queue.getJob(jobId);
    const state = await existing?.getState?.();
    if (!existing || ['completed', 'failed'].includes(state)) {
      if (existing && state !== 'active') await existing.remove?.().catch(() => {});
      await queue.add('AUTOMATIC_REVIEW_PUBLISH', { operationId: String(operation._id), workspace: String(operation.workspace), attempt: 0 }, { jobId, attempts: 1 });
      queued += 1;
    }
  }
  const result = { ready: operations.filter((item) => item.status === 'READY').length, uncertain: operations.filter((item) => item.status === 'UNCERTAIN').length, queued, reconciliations, reconciliationExhausted };
  logger.info?.('Automatic review publishing recovery completed', result);
  return result;
}
