import AutomaticReviewPublishingOperation from '../models/AutomaticReviewPublishingOperation.js';
import { automaticPublishingExecutionJobId, automaticPublishingReconciliationJobId } from './jobQueue.js';

// Recovery only re-enqueues durable operations. UNCERTAIN operations are read
// reconciliations; they are never sent directly back to Google for another write.
export async function recoverAutomaticReviewPublishingOperations({ queue, limit = 100, logger = console } = {}) {
  if (!queue) return { ready: 0, uncertain: 0, queued: 0, reconciliations: 0 };
  const operations = await AutomaticReviewPublishingOperation.find({ status: { $in: ['READY', 'UNCERTAIN'] } })
    .select('_id workspace status attemptCount').sort('updatedAt').limit(limit).lean();
  let queued = 0;
  let reconciliations = 0;
  for (const operation of operations) {
    if (operation.status === 'UNCERTAIN') {
      const jobId = automaticPublishingReconciliationJobId({ operationId: operation._id, workspace: operation.workspace });
      const existing = await queue.getJob(jobId);
      const state = await existing?.getState?.();
      if (!existing || ['completed', 'failed'].includes(state)) {
        if (existing && state !== 'active') await existing.remove?.().catch(() => {});
        await queue.add('AUTOMATIC_REVIEW_PUBLISH_RECONCILE', { operationId: String(operation._id), workspace: String(operation.workspace) }, { jobId });
        reconciliations += 1;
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
  const result = { ready: operations.filter((item) => item.status === 'READY').length, uncertain: operations.filter((item) => item.status === 'UNCERTAIN').length, queued, reconciliations };
  logger.info?.('Automatic review publishing recovery completed', result);
  return result;
}
