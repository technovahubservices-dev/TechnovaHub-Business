import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import { Worker } from 'bullmq';
import { connectDatabase, disconnectDatabase } from './config/db.js';
import ScheduledAction from './models/ScheduledAction.js';
import { REVIEW_DRAFT_BACKFILL, processReviewDraftJob } from './services/reviewReplyBackfillService.js';
import { createReviewGemini } from './services/reviewGeminiGate.js';
import { readAiConfig } from './config/ai.js';
import { configureReviewPolling } from './services/reviewPollingScheduler.js';
import { closeJobQueue, getFailedJobDiagnostics, getJobQueue, getJobQueueCounts, getReviewPollingSchedulerMetadata, jobQueueName, redisOptions } from './services/jobQueue.js';
import { readGoogleConfig } from './config/google.js';
import { createGoogleConnectionService } from './services/googleConnectionService.js';
import { synchronizeLinkedLocation, enqueueDiscoveredReviewSync } from './services/backgroundReviewSyncService.js';
import GoogleConnection from './models/GoogleConnection.js';
import ReviewProcessingClaim from './models/ReviewProcessingClaim.js';
import ReviewReplyDraft from './models/ReviewReplyDraft.js';

dotenv.config({ path: fileURLToPath(new URL('./.env', import.meta.url)), quiet: true });
const redis = redisOptions();
const queueName = jobQueueName();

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
    await Promise.all([ReviewProcessingClaim.init(), ReviewReplyDraft.init()]);
    const queue = await getJobQueue();
    const reviewAiConfig = readAiConfig();
    const ai = createReviewGemini(reviewAiConfig, await queue.getBackend().client);
    console.info('Review suggestion worker configuration', { model: reviewAiConfig.model, geminiKeyConfigured: Boolean(reviewAiConfig.apiKey) });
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
    const worker = new Worker(queueName, async (job, token) => {
      if (job.name === 'REVIEW_PROCESSING' || job.name === REVIEW_DRAFT_BACKFILL) {
        return processReviewDraftJob(job, token, { ai });
      }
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
      if (job.name.startsWith('AUTOMATIC_REVIEW_PUBLISH')) return { status: 'DISABLED', reasonCode: 'publishing_disabled' };
      if (!job.data?.scheduledActionId) throw new Error('unsupported_job_type');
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
    const shutdown = async () => { await worker.close(); await closeJobQueue(); await disconnectDatabase(); };
    process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
  };
  run().catch(async (error) => {
    console.error('Worker startup failed', { name: error.name, code: error.code });
    process.exitCode = 1;
    await Promise.allSettled([closeJobQueue(), disconnectDatabase()]);
  });
}
