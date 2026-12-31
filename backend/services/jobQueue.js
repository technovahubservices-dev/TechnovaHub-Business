import { createHash } from 'node:crypto';
let queue;
let queueReady;
const reviewSyncEnqueueLocks = new Map();
const withEnqueueMetadata = (job, metadata) => new Proxy(job, {
  get(target, property, receiver) {
    if (Object.prototype.hasOwnProperty.call(metadata, property)) return metadata[property];
    return Reflect.get(target, property, target);
  },
});
export const jobQueueName = () => process.env.JOB_QUEUE_NAME?.trim() || 'technovahub-actions';
export const customJobId = (prefix, parts) => `${prefix}-${createHash('sha256').update(JSON.stringify(parts)).digest('hex')}`;
export function redisOptions(redisUrl = process.env.REDIS_URL) {
  const value = redisUrl?.trim();
  if (!value) return null;
  const url = new URL(value);
  const database = url.pathname.slice(1);
  if (!['redis:', 'rediss:'].includes(url.protocol) || (database && !/^\d+$/.test(database))) throw new Error('Invalid REDIS_URL configuration.');
  return {
    host: url.hostname, port: Number(url.port || 6379), ...(database ? { db: Number(database) } : {}),
    ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
    ...(url.protocol === 'rediss:' ? { tls: {} } : {}),
  };
}
export async function getJobQueue() {
  const connection = redisOptions();
  if (!connection) return null;
  queueReady ??= (async () => {
    const { Queue } = await import('bullmq');
    const name = jobQueueName();
    queue = new Queue(name, {
      connection: { ...connection, connectTimeout: 5000, commandTimeout: 5000, maxRetriesPerRequest: 1 },
      defaultJobOptions: { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: 100, removeOnFail: 100 },
    });
    queue.on('error', (error) => console.error('Redis queue error', { name: error.name, code: error.code }));
    try {
      await queue.waitUntilReady();
      console.info('BullMQ queue ready', { queue: name });
      return queue;
    } catch (error) {
      await queue.close().catch(() => {});
      queue = null;
      queueReady = null;
      throw error;
    }
  })();
  return queueReady;
}
export async function enqueueGooglePostPublicationRetry({ operationId, workspace, operationVersion, attempt, delay }) { const q = await getJobQueue(); if (!q) return null; const version = Number(operationVersion); const retryAttempt = Number(attempt); if (!Number.isInteger(version) || version < 1 || !Number.isInteger(retryAttempt) || retryAttempt < 1) throw Object.assign(new Error('Invalid Google Post retry identity.'), { code: 'invalid_retry_identity' }); const jobId = customJobId('google-post-retry', { operationId: String(operationId), workspace: String(workspace), operationVersion: version, attempt: retryAttempt }); return q.add('GOOGLE_POST_PUBLICATION', { operationId: String(operationId), workspace: String(workspace), operationVersion: version, attempt: retryAttempt }, { jobId, delay: Math.max(0, Number(delay) || 0), attempts: 1 }); }
export async function enqueueGooglePostPublicationReconciliation({ operationId, workspace, delay = 0 }) { const q = await getJobQueue(); if (!q) return null; const jobId = customJobId('google-post-reconcile', { operationId: String(operationId), workspace: String(workspace) }); return q.add('GOOGLE_POST_RECONCILE', { operationId: String(operationId), workspace: String(workspace) }, { jobId, delay: Math.max(0, Number(delay) || 0), attempts: 1 }); }
export const postPublishedEmailJobId = ({ workspace, eventKey }) => customJobId('google-post-published-email', { workspace: String(workspace), eventKey: String(eventKey) });
export async function enqueuePostPublishedEmailNotification(input) {
  const workspace = input?.workspaceId ?? input?.workspace;
  const eventKey = String(input?.eventKey || (input?.operationId ? `operation:${input.operationId}` : ''));
  if (!workspace || !eventKey) throw Object.assign(new Error('Post published email notification identity is incomplete.'), { code: 'invalid_post_email_identity' });
  const q = await getJobQueue(); if (!q) return null;
  const payload = { ...input, workspaceId: String(workspace), eventKey };
  const jobId = postPublishedEmailJobId({ workspace, eventKey });
  return q.add('POST_PUBLISHED_EMAIL_NOTIFICATION', payload, { jobId, attempts: 3, backoff: { type: 'exponential', delay: 30_000 } });
}
export const seoAuditJobId = ({ auditId, workspace }) => customJobId('seo-audit', { auditId: String(auditId), workspace: String(workspace) });
export async function enqueueSeoAudit({ auditId, workspace }, { queue: suppliedQueue, replaceTerminal = false } = {}) {
  if (!auditId || !workspace) throw Object.assign(new Error('SEO audit job identity is incomplete.'), { code: 'invalid_seo_audit_identity' });
  const q = suppliedQueue ?? await getJobQueue(); if (!q) return null;
  const jobId = seoAuditJobId({ auditId, workspace });
  if (replaceTerminal && typeof q.getJob === 'function') {
    const existing = await q.getJob(jobId);
    if (existing) {
      const state = await existing.getState?.();
      if (['completed', 'failed'].includes(state)) await existing.remove?.();
      else return existing;
    }
  }
  return q.add('SEO_AUDIT', { auditId: String(auditId), workspace: String(workspace) }, { jobId, attempts: 2, backoff: { type: 'exponential', delay: 30_000 } });
}
export async function enqueueGooglePostOneTimeGeneration({ scheduleId, workspace, version = 1, delay = 0 }) { const q = await getJobQueue(); if (!q) return null; const normalizedVersion = Number(version); if (!scheduleId || !workspace || !Number.isInteger(normalizedVersion) || normalizedVersion < 1) throw Object.assign(new Error('Invalid one-time generation identity.'), { code: 'invalid_one_time_generation_identity' }); const jobId = customJobId('google-post-one-time-generation', { scheduleId: String(scheduleId), workspace: String(workspace), version: normalizedVersion }); return q.add('GOOGLE_POST_ONE_TIME_GENERATION', { scheduleId: String(scheduleId), workspace: String(workspace), version: normalizedVersion }, { jobId, delay: Math.max(0, Number(delay) || 0), attempts: 3, backoff: { type: 'exponential', delay: 5000 } }); }
export const googlePostWeeklyAutomationTestJobId = ({ workspace }) => customJobId('google-post-weekly-automation-test', { workspace: String(workspace), testRunId: 'weekly-automation-test:v1' });
export async function enqueueGooglePostWeeklyAutomationTest({ workspace, googleConnection, accountId, locationId, timezone, ownerUserId }) { const q = await getJobQueue(); if (!q) return null; if (!workspace || !googleConnection || !accountId || !locationId || !ownerUserId) throw Object.assign(new Error('Weekly automation test identity is incomplete.'), { code: 'invalid_weekly_automation_test_identity' }); const jobId = googlePostWeeklyAutomationTestJobId({ workspace }); return q.add('GOOGLE_POST_WEEKLY_AUTOMATION_TEST', { workspace: String(workspace), googleConnection: String(googleConnection), accountId: String(accountId), locationId: String(locationId), timezone: timezone || 'UTC', ownerUserId: String(ownerUserId), testRunId: 'weekly-automation-test:v1' }, { jobId, attempts: 1, removeOnComplete: 100, removeOnFail: 100 }); }
export async function enqueueAction(action){const q=await getJobQueue();if(!q)return null;const operationVersion=Number(action.operationVersion);if(!Number.isInteger(operationVersion)||operationVersion<1)throw Object.assign(new Error("operationVersion is required."),{code:"invalid_operation_version"});return q.add(action.actionType,{scheduledActionId:String(action._id),workspace:String(action.workspace),resourceType:action.resourceType,resourceId:action.resourceId,operationVersion,version:operationVersion},{jobId:`${String(action._id)}-${operationVersion}`,delay:Math.max(0,new Date(action.scheduledAt)-Date.now())});}
export const instagramPublicationJobId = ({ publicationId, workspace }) => customJobId('instagram-publication', { publicationId: String(publicationId), workspace: String(workspace) });
export async function enqueueInstagramPublication({ publicationId, workspace, scheduledAt = 0 }) {
  const q = await getJobQueue();
  if (!q) return null;
  const jobId = instagramPublicationJobId({ publicationId, workspace });
  const existing = await q.getJob?.(jobId);
  if (existing) {
    const state = await existing.getState?.();
    if (!['completed', 'failed'].includes(state)) return existing;
    await existing.remove?.();
  }
  return q.add('INSTAGRAM_PUBLICATION', { publicationId: String(publicationId), workspace: String(workspace) }, { jobId, delay: Math.max(0, new Date(scheduledAt || 0).getTime() - Date.now()), attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: 100, removeOnFail: 100 });
}
export async function enqueueReviewProcessing({ workspace, accountId, locationId, googleReviewId, googleReviewDocumentId, operationVersion = 'v1' }) {
  const q = await getJobQueue();
  if (!q) return null;
  const jobId = reviewProcessingJobId({ workspace, accountId, locationId, googleReviewId, googleReviewDocumentId, operationVersion });
  return q.add('REVIEW_PROCESSING', { workspace: String(workspace), accountId, locationId, googleReviewId, googleReviewDocumentId: String(googleReviewDocumentId), operationVersion }, { jobId, attempts: 3, backoff: { type: 'exponential', delay: 30_000 } });
}
export const reviewProcessingJobId = ({ workspace, accountId, locationId, googleReviewId, googleReviewDocumentId, operationVersion = 'v1' }) => customJobId('review-processing', { workspace, accountId, locationId, googleReviewId, googleReviewDocumentId, operationVersion });
export const automaticPublishingJobId = ({ workspace, connectionId, accountId, locationId, googleReviewId, googleReviewDocumentId, draftId, policyVersion = 'v1' }) => customJobId('automatic-review-publish', { workspace, connectionId, accountId, locationId, googleReviewId, googleReviewDocumentId, draftId, policyVersion });
export async function enqueueAutomaticPublishingPreparation(identity) { const q = await getJobQueue(); if (!q) return null; return q.add('AUTOMATIC_REVIEW_PUBLISH_PREPARE', { workspace: String(identity.workspace), ...(identity.connectionId ? { connectionId: String(identity.connectionId) } : {}), accountId: identity.accountId, locationId: identity.locationId, googleReviewId: identity.googleReviewId, googleReviewDocumentId: String(identity.googleReviewDocumentId), draftId: String(identity.draftId), policyVersion: identity.policyVersion ?? 'v1' }, { jobId: automaticPublishingJobId(identity), attempts: 1 }); }
export const automaticPublishingExecutionJobId = ({ operationId, workspace, attempt = 0 }) => customJobId('automatic-review-execution', { operationId: String(operationId), workspace: String(workspace), attempt });
export async function enqueueAutomaticPublishingExecution({ operationId, workspace, attempt = 0, delay = 0 }) { const q = await getJobQueue(); if (!q) return null; return q.add('AUTOMATIC_REVIEW_PUBLISH', { operationId: String(operationId), workspace: String(workspace), attempt }, { jobId: automaticPublishingExecutionJobId({ operationId, workspace, attempt }), attempts: 1, ...(delay ? { delay } : {}) }); }
export const automaticPublishingReconciliationJobId = ({ operationId, workspace }) => customJobId('automatic-review-reconcile', { operationId: String(operationId), workspace: String(workspace) });
export async function enqueueAutomaticPublishingReconciliation({ operationId, workspace }) { const q = await getJobQueue(); if (!q) return null; return q.add('AUTOMATIC_REVIEW_PUBLISH_RECONCILE', { operationId: String(operationId), workspace: String(workspace) }, { jobId: automaticPublishingReconciliationJobId({ operationId, workspace }), attempts: 1 }); }
export async function enqueueAutomaticPublishingShadow({ operationId, workspace }) { const q = await getJobQueue(); if (!q) return null; return q.add('AUTOMATIC_REVIEW_PUBLISH_SHADOW', { operationId: String(operationId), workspace: String(workspace) }, { jobId: customJobId('automatic-review-shadow', { operationId: String(operationId), workspace: String(workspace) }), attempts: 1 }); }
export const monthlyAnalyticsReportJobId = ({ workspace, locationId, month, reportType = 'MONTHLY_ANALYTICS' }) => customJobId('monthly-analytics-report', { workspace: String(workspace), locationId: String(locationId), month, reportType });
export async function enqueueMonthlyAnalyticsReport({ workspace, connectionId, accountId, locationId, month, reportType = 'MONTHLY_ANALYTICS', delay = 0 }, { queue: suppliedQueue } = {}) {
  if (!workspace || !connectionId || !accountId || !locationId || !/^\d{4}-(0[1-9]|1[0-2])$/.test(String(month))) throw Object.assign(new Error('Monthly analytics report identity is incomplete.'), { code: 'invalid_monthly_report_identity' });
  const q = suppliedQueue ?? await getJobQueue(); if (!q) return null;
  const jobId = monthlyAnalyticsReportJobId({ workspace, locationId, month, reportType });
  return q.add('MONTHLY_ANALYTICS_REPORT', { workspace: String(workspace), connectionId: String(connectionId), accountId: String(accountId), locationId: String(locationId), month: String(month), reportType }, { jobId, delay: Math.max(0, Number(delay) || 0), attempts: 3, backoff: { type: 'exponential', delay: 60_000 }, removeOnComplete: 100, removeOnFail: 100 });
}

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
export const reviewSyncJobId = ({ workspace, connectionId, accountId, locationId }) => customJobId('review-sync', { workspace, connectionId, accountId, locationId });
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
    source: 'stored_bullmq_failed_job',
    jobName: job.name,
    jobId: job.id,
    attemptsMade: job.attemptsMade,
    maxAttempts: job.opts?.attempts ?? 1,
    failedAt: job.finishedOn ? new Date(job.finishedOn).toISOString() : undefined,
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
export async function closeJobQueue() {
  try { await queue?.close(); }
  finally { queue = null; queueReady = null; }
}
