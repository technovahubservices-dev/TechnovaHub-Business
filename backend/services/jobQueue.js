let queue;
const reviewSyncEnqueueLocks = new Map();
const withEnqueueMetadata = (job, metadata) => new Proxy(job, {
  get(target, property, receiver) {
    if (Object.prototype.hasOwnProperty.call(metadata, property)) return metadata[property];
    return Reflect.get(target, property, target);
  },
});
export function redisOptions() { const value = process.env.REDIS_URL?.trim(); if (!value) return null; const url = new URL(value); return { host: url.hostname, port: Number(url.port || 6379), ...(url.username ? { username: decodeURIComponent(url.username) } : {}), ...(url.password ? { password: decodeURIComponent(url.password) } : {}), ...(url.protocol === 'rediss:' ? { tls: {} } : {}) }; }
export async function getJobQueue(){if(queue)return queue;const connection=redisOptions();if(!connection)return null;const queueName=process.env.JOB_QUEUE_NAME??'technovahub-actions';const {Queue}=await import('bullmq');queue=new Queue(queueName,{connection,defaultJobOptions:{attempts:3,backoff:{type:'exponential',delay:5000},removeOnComplete:100,removeOnFail:100}});queue.on('error',(error)=>console.error('Redis queue error',{name:error.name,code:error.code}));try { await queue.waitUntilReady(); console.info('BullMQ queue ready', { queue: queueName }); } catch (error) { console.error('BullMQ queue unavailable', { queue: queueName, name: error.name, code: error.code ?? 'redis_unavailable' }); throw error; } return queue;}
export async function enqueueAction(action){const q=await getJobQueue();if(!q)return null;return q.add(action.actionType,{scheduledActionId:String(action._id),workspace:String(action.workspace),resourceType:action.resourceType,resourceId:action.resourceId},{jobId:String(action._id),delay:Math.max(0,new Date(action.scheduledAt)-Date.now())});}
export async function enqueueReviewProcessing({ workspace, accountId, locationId, googleReviewId, googleReviewDocumentId, operationVersion = 'v1' }) {
  const q = await getJobQueue();
  if (!q) return null;
  const jobId = reviewProcessingJobId({ workspace, accountId, locationId, googleReviewId, googleReviewDocumentId, operationVersion });
  return q.add('REVIEW_PROCESSING', { workspace: String(workspace), accountId, locationId, googleReviewId, googleReviewDocumentId: String(googleReviewDocumentId), operationVersion }, { jobId, attempts: 3, backoff: { type: 'exponential', delay: 30_000 } });
}
export const reviewProcessingJobId = ({ workspace, accountId, locationId, googleReviewId, googleReviewDocumentId, operationVersion = 'v1' }) => `review-processing-${workspace}-${accountId}-${locationId}-${googleReviewId}-${googleReviewDocumentId}-${operationVersion}`;
export const automaticPublishingJobId = ({ workspace, accountId, locationId, googleReviewId, googleReviewDocumentId, draftId, policyVersion = 'v1' }) => `automatic-review-publish-${workspace}-${accountId}-${locationId}-${googleReviewId}-${googleReviewDocumentId}-${draftId}-${policyVersion}`;
export async function enqueueAutomaticPublishingPreparation(identity) { const q = await getJobQueue(); if (!q) return null; return q.add('AUTOMATIC_REVIEW_PUBLISH_PREPARE', { workspace: String(identity.workspace), accountId: identity.accountId, locationId: identity.locationId, googleReviewId: identity.googleReviewId, googleReviewDocumentId: String(identity.googleReviewDocumentId), draftId: String(identity.draftId), policyVersion: identity.policyVersion ?? 'v1' }, { jobId: automaticPublishingJobId(identity), attempts: 1 }); }
export async function enqueueAutomaticPublishingExecution({ operationId, workspace }) { const q = await getJobQueue(); if (!q) return null; return q.add('AUTOMATIC_REVIEW_PUBLISH', { operationId: String(operationId), workspace: String(workspace) }, { jobId: `automatic-review-publish-${workspace}-${operationId}`, attempts: 1 }); }
export async function enqueueAutomaticPublishingShadow({ operationId, workspace }) { const q = await getJobQueue(); if (!q) return null; return q.add('AUTOMATIC_REVIEW_PUBLISH_SHADOW', { operationId: String(operationId), workspace: String(workspace) }, { jobId: `automatic-review-shadow-${workspace}-${operationId}`, attempts: 1 }); }

export async function enqueueReviewSync({ workspace, connectionId, accountId, locationId }, { queue: suppliedQueue } = {}) {
  if (!workspace || !connectionId || !accountId || !locationId) throw Object.assign(new Error('Review sync job identity is incomplete.'), { code: 'invalid_review_sync_identity' });
  const q = suppliedQueue ?? await getJobQueue();
  if (!q) return null;
  const jobId = reviewSyncJobId({ workspace, connectionId, accountId, locationId });
  const previous = reviewSyncEnqueueLocks.get(jobId) ?? Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  const chain = previous.then(() => current);
  reviewSyncEnqueueLocks.set(jobId, chain);
  try {
    await previous;
    const existing = await q.getJob?.(jobId);
    if (existing) {
      const state = await existing.getState?.();
      if (state === 'completed' || state === 'failed') await existing.remove?.();
      else {
        return withEnqueueMetadata(existing, { wasCreated: false, deduplicated: true });
      }
    }
    const job = await q.add('REVIEW_SYNC', reviewSyncJobPayload({ workspace, connectionId, accountId, locationId }), { jobId, attempts: 3, backoff: { type: 'exponential', delay: 60_000, }, removeOnComplete: true, removeOnFail: true });
    return withEnqueueMetadata(job, { wasCreated: true, deduplicated: false });
  } catch (error) {
    error.code = error.code ?? 'review_sync_enqueue_failed';
    throw error;
  } finally {
    release();
    if (reviewSyncEnqueueLocks.get(jobId) === chain) reviewSyncEnqueueLocks.delete(jobId);
  }
}
export const reviewSyncJobPayload = ({ workspace, connectionId, accountId, locationId }) => ({ workspace: String(workspace), connectionId: String(connectionId), accountId, locationId });
export const reviewSyncJobId = ({ workspace, connectionId, accountId, locationId }) => `review-sync-${workspace}-${connectionId}-${accountId}-${locationId}`;
export async function getJobQueueCounts() {
  const q = await getJobQueue();
  if (!q) return null;
  return q.getJobCounts('waiting', 'active', 'delayed', 'completed', 'failed');
}
export const sanitizeJobError = (error) => String(error ?? 'job failed')
  .replace(/https?:\/\/[^\s]+/gi, '[endpoint]')
  .replace(/bearer\s+[^\s]+/gi, 'Bearer [redacted]')
  .replace(/(redis|mongodb(?:\+srv)?):\/\/[^\s]+/gi, '$1://[redacted]')
  .slice(0, 240);
export async function getFailedJobDiagnostics(limit = 10) {
  const q = await getJobQueue();
  if (!q) return null;
  const jobs = await q.getFailed(0, Math.max(0, limit - 1));
  return jobs.map((job) => ({
    jobName: job.name,
    jobId: job.id,
    attemptsMade: job.attemptsMade,
    maxAttempts: job.opts?.attempts ?? 1,
    errorName: job.failedReason ? (job.failedReason.name ?? 'Error') : 'Error',
    errorMessage: sanitizeJobError(job.failedReason?.message ?? job.failedReason),
  }));
}
export async function getReviewPollingSchedulerMetadata(suppliedQueue) {
  const q = suppliedQueue ?? await getJobQueue();
  if (!q?.getJobScheduler) return null;
  const scheduler = await q.getJobScheduler('review-polling');
  if (!scheduler) return null;
  return {
    id: scheduler.key ?? scheduler.id ?? 'review-polling',
    name: scheduler.name,
    next: scheduler.next,
    every: scheduler.every,
    pattern: scheduler.pattern,
    iterationCount: scheduler.iterationCount,
  };
}
export async function closeJobQueue(){if(queue){await queue.close();queue=null;}}
