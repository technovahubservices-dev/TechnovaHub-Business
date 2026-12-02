import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { Worker } from 'bullmq';
import { connectDatabase, disconnectDatabase } from './config/db.js';
import Business from './models/Business.js';
import GoogleReview from './models/GoogleReview.js';
import ScheduledAction from './models/ScheduledAction.js';
import { processAutomaticReviewReply } from './services/automaticReviewReplyService.js';
import { backfillReviewDrafts, throwOnRetryableGeneration } from './services/reviewReplyBackfillService.js';
import { configureReviewPolling } from './services/reviewPollingScheduler.js';
import { getFailedJobDiagnostics, getJobQueueCounts, getReviewPollingSchedulerMetadata, redisOptions } from './services/jobQueue.js';
import { readGoogleConfig } from './config/google.js';
import { createGoogleConnectionService } from './services/googleConnectionService.js';
import { synchronizeLinkedLocation, enqueueDiscoveredReviewSync } from './services/backgroundReviewSyncService.js';
import GoogleConnection from './models/GoogleConnection.js';
import { automaticPublishingEnabled, recordPublishingDisabled } from './services/automaticReviewReplyEligibilityService.js';
import { runAutomaticReviewPublishingShadow } from './services/automaticReviewPublishingShadowService.js';
import { publishAutomaticReviewReply } from './services/automaticReviewPublishingService.js';

dotenv.config();
const redis = redisOptions();
const queueName = process.env.JOB_QUEUE_NAME ?? 'technovahub-actions';

if (!redis) {
  console.error('REDIS_URL is required for the worker.');
  process.exitCode = 1;
} else if (!process.env.MONGODB_URI) {
  console.error('MONGODB_URI is required for the worker.');
  process.exitCode = 1;
} else {
  const run = async () => {
    console.info('Worker starting', { queue: queueName, redisConfigured: true });
    await connectDatabase(process.env.MONGODB_URI);
    await configureReviewPolling();
    try {
      const scheduler = await getReviewPollingSchedulerMetadata();
      if (scheduler) console.info('Review polling scheduler metadata', scheduler);
      else console.info('Review polling scheduler metadata unavailable', { schedulerId: 'review-polling', reason: 'not_found' });
    } catch (error) {
      console.warn('Review polling scheduler metadata unavailable', { schedulerId: 'review-polling', errorName: error?.name, code: error?.code ?? 'scheduler_metadata_unavailable' });
    }
    const googleConfig = readGoogleConfig();
    const googleConnection = googleConfig ? createGoogleConnectionService(googleConfig) : null;
    const worker = new Worker(queueName, async (job) => {
      if (job.name === 'REVIEW_PROCESSING') {
        const review = await GoogleReview.findOne({ _id: job.data.googleReviewDocumentId, workspace: job.data.workspace }).select('workspace reviewId').lean();
        if (!review) return { status: 'SKIPPED', reasonCode: 'review_not_found' };
        const business = await Business.findById(job.data.workspace).select('owner').lean();
        if (!business) return { status: 'SKIPPED', reasonCode: 'workspace_not_found' };
        if (job.data.googleReviewId && review.reviewId !== job.data.googleReviewId) return { status: 'SKIPPED', reasonCode: 'review_identity_mismatch' };
        return throwOnRetryableGeneration(await processAutomaticReviewReply({ reviewId: job.data.googleReviewDocumentId, workspaceId: job.data.workspace, userId: business.owner, mode: 'DRY_RUN', draftOnly: !automaticPublishingEnabled() }));
      }
      if (job.name === 'REVIEW_DRAFT_BACKFILL') return backfillReviewDrafts(job.data, { queuedAt: new Date(job.timestamp) });
      if (job.name === 'REVIEW_POLLING') {
        console.info('Review polling execution started', { jobId: job.id });
        const result = await enqueueDiscoveredReviewSync();
        console.info('Review polling execution completed', { jobId: job.id, targets: result.targets, jobs: result.jobs.length, enqueued: result.enqueuedCount ?? result.jobs.length, deduplicated: result.deduplicatedCount ?? 0, failures: result.failures?.length ?? 0 });
        try {
          const counts = await getJobQueueCounts();
          if (counts) console.info('BullMQ queue counts after review polling', { queue: queueName, waiting: counts.waiting ?? 0, active: counts.active ?? 0, delayed: counts.delayed ?? 0, completed: counts.completed ?? 0, failed: counts.failed ?? 0 });
          else console.warn('BullMQ queue counts unavailable', { queue: queueName, reason: 'queue_not_configured' });
          if (counts) {
            const failedJobs = await getFailedJobDiagnostics();
            if (failedJobs?.length) console.warn('BullMQ failed job diagnostics', { queue: queueName, jobs: failedJobs });
          }
        } catch (error) {
          console.warn('BullMQ queue counts unavailable', { queue: queueName, errorName: error?.name, code: error?.code ?? 'queue_counts_unavailable' });
        }
        return result;
      }
      if (job.name === 'REVIEW_SYNC') {
        const identity = { workspace: job.data?.workspace, connectionId: job.data?.connectionId, accountId: job.data?.accountId, locationId: job.data?.locationId };
        console.info('Review-sync job received', { jobId: job.id, jobName: job.name, ...identity });
        console.info('Review-sync job processing started', { jobId: job.id, jobName: job.name });
        try {
          if (!googleConnection) {
            const result = { status: 'SKIPPED', reasonCode: 'google_not_configured' };
            console.info('Review-sync job processing completed', { jobId: job.id, jobName: job.name, status: result.status, reasonCode: result.reasonCode });
            return result;
          }
          const record = await GoogleConnection.findOne({ _id: job.data.connectionId, workspace: job.data.workspace, credentials: { $exists: true }, disconnectPending: { $ne: true }, reconnectRequired: { $ne: true } }).select('_id user workspace').lean();
          if (!record) {
            const result = { status: 'SKIPPED', reasonCode: 'connection_unavailable' };
            console.info('Review-sync job processing completed', { jobId: job.id, jobName: job.name, status: result.status, reasonCode: result.reasonCode });
            return result;
          }
          const result = await synchronizeLinkedLocation({ target: { ...job.data, userId: record.user }, connection: googleConnection });
          console.info('Review-sync job processing completed', { jobId: job.id, jobName: job.name, status: result?.status, totalFetched: result?.totalFetched ?? 0, createdCount: result?.createdCount ?? 0, updatedCount: result?.updatedCount ?? 0, unchangedCount: result?.unchangedCount ?? 0 });
          return result;
        } catch (error) {
          const safeMessage = String(error?.message ?? 'review sync job failed').replace(/https?:\/\/[^\s]+/gi, '[endpoint]').replace(/bearer\s+[^\s]+/gi, 'Bearer [redacted]').slice(0, 240);
          console.error('Review-sync job processing failed', { jobId: job.id, jobName: job.name, errorName: error?.name, errorMessage: safeMessage, code: error?.code ?? 'review_sync_failed' });
          throw error;
        }
      }
      if (job.name === 'AUTOMATIC_REVIEW_PUBLISH_PREPARE') {
        const identity = { workspace: job.data.workspace, accountId: job.data.accountId, locationId: job.data.locationId, googleReviewId: job.data.googleReviewId, googleReviewDocumentId: job.data.googleReviewDocumentId, draftId: job.data.draftId, policyVersion: job.data.policyVersion ?? 'v1' };
        if (!mongoose.isObjectIdOrHexString(identity.googleReviewDocumentId) || !mongoose.isObjectIdOrHexString(identity.draftId) || typeof identity.googleReviewId !== 'string' || !identity.googleReviewId.trim()) return { status: 'SKIPPED', reasonCode: 'malformed_review_identity' };
        if (!automaticPublishingEnabled()) return recordPublishingDisabled({ ...identity, reviewId: identity.googleReviewId, draft: identity.draftId });
        const { enqueueAutomaticPublishingExecution } = await import('./services/jobQueue.js');
        const reviewForOperation = await GoogleReview.findOne({ _id: identity.googleReviewDocumentId, workspace: identity.workspace }).select('_id reviewId googleConnection accountId locationId').lean();
        if (!reviewForOperation || reviewForOperation.reviewId !== identity.googleReviewId || reviewForOperation.accountId !== identity.accountId || reviewForOperation.locationId !== identity.locationId) return { status: 'SKIPPED', reasonCode: 'review_identity_mismatch' };
        const draftForOperation = await (await import('./models/ReviewReplyDraft.js')).default.findOne({ _id: identity.draftId, workspace: identity.workspace, googleConnection: reviewForOperation.googleConnection, accountId: identity.accountId, locationId: identity.locationId, reviewId: identity.googleReviewId }).select('_id').lean();
        if (!draftForOperation) return { status: 'SKIPPED', reasonCode: 'draft_identity_mismatch' };
        const operationKey = [identity.workspace, identity.accountId, identity.locationId, identity.googleReviewId, identity.draftId, identity.policyVersion].join(':');
        const operation = await (await import('./models/AutomaticReviewPublishingOperation.js')).default.findOneAndUpdate({ operationKey }, { $setOnInsert: { workspace: identity.workspace, accountId: identity.accountId, locationId: identity.locationId, reviewId: identity.googleReviewId, draft: identity.draftId, googleConnection: reviewForOperation.googleConnection, policyVersion: identity.policyVersion, operationKey, status: 'ELIGIBILITY_CHECK' } }, { upsert: true, returnDocument: 'after' }).lean();
        await enqueueAutomaticPublishingExecution({ operationId: operation._id, workspace: identity.workspace });
        return { status: 'QUEUED', operationId: operation._id };
      }
      if (job.name === 'AUTOMATIC_REVIEW_PUBLISH') return publishAutomaticReviewReply({ operationId: job.data.operationId, workspaceId: job.data.workspace, connectionService: googleConnection });
      if (job.name === 'AUTOMATIC_REVIEW_PUBLISH_SHADOW') return runAutomaticReviewPublishingShadow({ operationId: job.data.operationId, workspaceId: job.data.workspace });
      const action = await ScheduledAction.findById(job.data.scheduledActionId);
      if (!action || action.status === 'CANCELLED') return { status: 'SKIPPED' };
      if (action.actionType === 'GOOGLE_POST_PUBLICATION') throw new Error('Automatic Google publishing is disabled.');
      await ScheduledAction.updateOne({ _id: action._id }, { status: 'COMPLETED', completedAt: new Date(), $inc: { attempts: 1 } });
      return { status: 'COMPLETED' };
    }, { connection: redis });
    worker.on('failed', async (job, error) => {
      const safeMessage = String(error?.message ?? 'job failed').replace(/https?:\/\/[^\s]+/gi, '[endpoint]').replace(/bearer\s+[^\s]+/gi, 'Bearer [redacted]').slice(0, 240);
      console.error('Background job failed', { jobId: job?.id, name: job?.name, failureStage: job?.name === 'REVIEW_POLLING' ? 'discover_and_enqueue' : 'job_processor', errorName: error?.name, errorMessage: safeMessage, code: error?.code ?? 'job_failed' });
      if (job?.data?.scheduledActionId) {
        await ScheduledAction.updateOne({ _id: job.data.scheduledActionId }, { status: 'FAILED', lastError: 'Scheduled action failed.', $inc: { attempts: 1 } }).catch(() => {});
      }
    });
    worker.on('error', (error) => console.error('BullMQ worker error', { name: error.name, code: error.code ?? 'worker_error' }));
    await worker.waitUntilReady();
    console.info('BullMQ worker ready', { queue: queueName });
    const shutdown = async () => { await worker.close(); await disconnectDatabase(); };
    process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
  };
  run().catch((error) => { console.error('Worker startup failed', { name: error.name, code: error.code }); process.exitCode = 1; });
}
