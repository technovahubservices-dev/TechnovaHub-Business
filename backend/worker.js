import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import { Worker } from 'bullmq';
import { connectDatabase, disconnectDatabase } from './config/db.js';
import ScheduledAction from './models/ScheduledAction.js';
import { REVIEW_DRAFT_BACKFILL, processReviewDraftJob } from './services/reviewReplyBackfillService.js';
import { createReviewGemini } from './services/reviewGeminiGate.js';
import { readAiConfig } from './config/ai.js';
import { readOpenAIConfig } from './config/openai.js';
import { createOpenAIImageGenerationService } from './services/openaiImageGenerationService.js';
import { configureReviewPolling } from './services/reviewPollingScheduler.js';
import { closeJobQueue, getFailedJobDiagnostics, getJobQueue, getJobQueueCounts, getReviewPollingSchedulerMetadata, jobQueueName, redisOptions } from './services/jobQueue.js';
import { readGoogleConfig } from './config/google.js';
import { readMetaConfig } from './config/meta.js';
import { createGoogleConnectionService } from './services/googleConnectionService.js';
import { googleBusinessProfileClient } from './services/googleBusinessProfileClient.js';
import { createGooglePostGenerationService, createGooglePostKeywordContextLoader, createGooglePostProfileContextLoader, ensureGooglePostGenerationIndexes } from './services/googlePostGenerationService.js';
import GooglePostWeeklyGeneration from './models/GooglePostWeeklyGeneration.js';
import GooglePostManualTestGeneration from './models/GooglePostManualTestGeneration.js';
import NotificationDeliveryFailure from './models/NotificationDeliveryFailure.js';
import { synchronizeLinkedLocation, enqueueDiscoveredReviewSync } from './services/backgroundReviewSyncService.js';
import GoogleConnection from './models/GoogleConnection.js';
import ReviewProcessingClaim from './models/ReviewProcessingClaim.js';
import ReviewReplyDraft from './models/ReviewReplyDraft.js';
import GoogleReview from './models/GoogleReview.js';
import WorkspaceAISettings from './models/WorkspaceAISettings.js';
import AutomaticReviewReplyProcessing from './models/AutomaticReviewReplyProcessing.js';
import AutomaticReviewPublishingOperation from './models/AutomaticReviewPublishingOperation.js';
import SeoAuditSchedule from './models/SeoAuditSchedule.js';
import { publishAutomaticReviewReply, reconcileUncertainAutomaticReviewReply } from './services/automaticReviewPublishingService.js';
import { reserveAutomaticPublishingOperation } from './services/automaticReviewReplyEligibilityService.js';
import { enqueueAutomaticPublishingExecution } from './services/jobQueue.js';
import { enqueueInstagramPublication } from './services/jobQueue.js';
import { recoverAutomaticReviewPublishingOperations } from './services/automaticReviewPublishingRecoveryService.js';
import { executeGooglePostPublicationJob, publishGooglePostOperation, synchronizeScheduledAction } from './services/googlePostPublishingService.js';
import GooglePostPublicationOperation from './models/GooglePostPublicationOperation.js';
import { recoverStaleGooglePostOperations, startGooglePostRecoveryScheduler, discoverEligibleGooglePostWorkspaces, dispatchWorkspaceRecovery, acquireRecoveryLock, renewRecoveryLock, releaseRecoveryLock } from './services/googlePostRecoveryService.js';
import { reconcileGooglePostOperation } from './services/googlePostReconciliationService.js';
import { googlePostSchedulerIntervalMs, runWeeklyGooglePostGeneration, startGooglePostGenerationScheduler } from './services/googlePostGenerationScheduler.js';
import { createWeeklyAutomationTestPublicationSchedule, runOneTimeGooglePostScheduleRecovery, startOneTimeGooglePostScheduleScheduler } from './services/googlePostOneTimeScheduleService.js';
import { startManagementTaskScheduler } from './services/managementTaskScheduler.js';
import { installProcessStreamGuards, processRuntimeDiagnostics } from './services/processStreamGuard.js';
import { createMonthlyAnalyticsReportService, MONTHLY_REPORT_JOB } from './services/monthlyAnalyticsReportService.js';
import { googlePerformanceClient } from './services/googlePerformanceClient.js';
import { enqueuePreviousMonthReports, startMonthlyReportScheduler } from './services/monthlyReportScheduler.js';
import { createGoogleDriveMediaService } from './services/googleDriveMediaService.js';
import { createGoogleDriveMediaAssetService } from './services/googleDriveMediaAssetService.js';
import { createWorkspaceBrandingService } from './services/workspaceBrandingService.js';
import AIGenerationUsage from './models/AIGenerationUsage.js';
import GoogleDriveMedia from './models/GoogleDriveMedia.js';
import ContentDraft from './models/ContentDraft.js';
import { deliverPostPublishedEmailNotification } from './services/postPublishedEmailService.js';
import { executeSeoAudit, seoAuditRecoveryIntervalMs } from './services/seoAuditJobService.js';
import { recoverStaleSeoAudits } from './services/seoAuditRecoveryService.js';
import { closeSeoBrowser } from './services/seoBrowserRenderer.js';
import { recoverDecemberWeeklySlot } from './services/googlePostWeeklyRecoveryService.js';
import { enqueueDueSeoAudits } from './services/seoAuditScheduleService.js';
import { createInstagramConnectionService } from './services/instagramConnectionService.js';
import { createInstagramDriveMediaService } from './services/instagramDriveMediaService.js';
import { publishInstagramPublication, recoverStaleInstagramPublications } from './services/instagramPublishingService.js';
import { createGoogleInstagramCrossPublishService } from './services/googleInstagramCrossPublishService.js';

installProcessStreamGuards();

dotenv.config({ path: fileURLToPath(new URL('./.env', import.meta.url)), quiet: true });
const redis = redisOptions();
const queueName = jobQueueName();
let metaConfig = null;

export async function configureReviewPollingSafely({ configure = configureReviewPolling, logger = console } = {}) {
  try {
    return await configure();
  } catch (error) {
    logger.warn?.('Review polling scheduler initialization failed; continuing worker startup', {
      errorName: error?.name,
      code: error?.code ?? 'review_polling_scheduler_failed',
      message: String(error?.message ?? 'Review polling scheduler unavailable').slice(0, 200),
    });
    return null;
  }
}

export function formatStartupError(error) {
  const sanitize = (value) => String(value ?? '').replace(/(?:mongodb(?:\+srv)?|redis(?:s)?):\/\/[^\s]+/gi, '[connection-redacted]').replace(/(?:bearer\s+|(?:api[_-]?key|token|secret|password)[=:]?)[^\s]+/gi, '[redacted]').slice(0, 240);
  const stackLocation = String(error?.stack ?? '').split('\n').find((line) => /^\s*at\s/.test(line))?.trim();
  return {
    name: error?.name ?? 'Error',
    code: error?.code ?? 'worker_startup_failed',
    message: sanitize(error?.message ?? 'Worker startup failed.'),
    ...(stackLocation ? { stackLocation: sanitize(stackLocation) } : {}),
  };
}

export function initializeGooglePostSchedulers({ googleConnection, redisClient, recover, generate, generationIntervalMs = googlePostSchedulerIntervalMs(), recoveryScheduler = startGooglePostRecoveryScheduler, generationScheduler = startGooglePostGenerationScheduler, logger = console } = {}) {
  const recovery = googleConnection ? recoveryScheduler({ recover, redis: redisClient }) : null;
  if (recovery) logger.info?.('Google Post recovery scheduler initialized', { intervalMs: 60_000 });
  const generation = generationScheduler({ run: generate, intervalMs: generationIntervalMs });
  logger.info?.('Google Post generation scheduler initialized', { intervalMs: generationIntervalMs });
  return { recovery, generation };
}

// Creates one isolated recovery invocation. The pagination cursor belongs to
// the invocation, so concurrent scheduler runs cannot share or poison it.
export function createGooglePostRecoveryRunner({
  googleConnection,
  redisClient,
  discover = discoverEligibleGooglePostWorkspaces,
  dispatch = dispatchWorkspaceRecovery,
  acquire = acquireRecoveryLock,
  renew = renewRecoveryLock,
  release = releaseRecoveryLock,
  recover = recoverStaleGooglePostOperations,
  processId = process.pid,
} = {}) {
  return async ({ lockLost = () => false } = {}) => {
    if (!googleConnection) return { status: 'SKIPPED', reasonCode: 'google_not_configured' };
    const workspaces = [];
    let afterId;
    let incomplete = false;
    for (;;) {
      if (lockLost()) break;
      let discovered;
      try { discovered = await discover({ limit: 50, afterId }); }
      catch (error) {
        console.warn('Google Post workspace discovery failed', { errorName: error?.name, code: error?.code ?? 'workspace_discovery_failed' });
        incomplete = true;
        break;
      }
      if (discovered.error) {
        console.warn('Google Post workspace discovery page failed', { errorName: discovered.error.name, code: discovered.error.code, afterId: afterId ? String(afterId) : undefined });
        incomplete = true;
        break;
      }
      workspaces.push(...discovered.workspaces);
      if (!discovered.hasMore || !discovered.nextAfterId || String(discovered.nextAfterId) === String(afterId)) break;
      afterId = discovered.nextAfterId;
    }
    return dispatch({
      workspaces,
      recoverWorkspace: async (workspace) => {
        if (lockLost()) return { status: 'SKIPPED', reasonCode: 'recovery_lock_lost' };
        const token = `${processId}:${workspace}:${Date.now()}`;
        const key = `technovahub:google-post-recovery:${workspace}`;
        if (!await acquire(redisClient, key, token)) return { status: 'SKIPPED', reasonCode: 'workspace_recovery_locked' };
        let workspaceLockLost = false;
        const heartbeat = setInterval(async () => { try { if (!await renew(redisClient, key, token)) workspaceLockLost = true; } catch { workspaceLockLost = true; } }, 40_000);
        heartbeat.unref?.();
        try { return await recover({ workspaceId: workspace, connectionService: googleConnection, lockLost: () => workspaceLockLost }); }
        finally { clearInterval(heartbeat); await release(redisClient, key, token).catch(() => {}); }
      },
      incomplete,
      nextAfterId: incomplete || lockLost() ? afterId : undefined,
    });
  };
}

if (!redis) {
  console.error('REDIS_URL is required for the worker.');
  process.exitCode = 1;
} else if (!process.env.MONGODB_URI) {
  console.error('MONGODB_URI is required for the worker.');
  process.exitCode = 1;
} else {
  const run = async () => {
    metaConfig = readMetaConfig();
    console.info('Worker starting', { queue: queueName, redisConfigured: true, runtime: processRuntimeDiagnostics() });
    await connectDatabase(process.env.MONGODB_URI);
    await ensureGooglePostGenerationIndexes();
     await SeoAuditSchedule.init();
    await Promise.all([ReviewProcessingClaim.init(), ReviewReplyDraft.init(), GoogleDriveMedia.init(), AIGenerationUsage.init(), GooglePostWeeklyGeneration.init(), GooglePostManualTestGeneration.init(), NotificationDeliveryFailure.init()]);
     const queue = await getJobQueue();
     const seoAuditScheduler = setInterval(() => { enqueueDueSeoAudits({ queue }).catch((error) => console.warn('SEO audit scheduler failed', { errorName: error?.name, code: error?.code ?? 'seo_schedule_failed' })); }, 60_000);
     seoAuditScheduler.unref?.();
     const seoAuditRecoveryScheduler = setInterval(() => { recoverStaleSeoAudits({ queue }).catch((error) => console.error('SEO audit stale recovery failed', { errorName: error?.name, code: error?.code ?? 'seo_recovery_failed', errorMessage: String(error?.message || 'SEO recovery failed').slice(0, 240) })); }, seoAuditRecoveryIntervalMs());
     seoAuditRecoveryScheduler.unref?.();
     await recoverStaleSeoAudits({ queue }).catch((error) => console.error('SEO audit startup recovery failed', { errorName: error?.name, code: error?.code ?? 'seo_recovery_failed', errorMessage: String(error?.message || 'SEO recovery failed').slice(0, 240) }));
    try {
      await recoverAutomaticReviewPublishingOperations({ queue });
    } catch (error) {
      console.warn('Automatic review publishing startup recovery failed; worker will continue', { errorName: error?.name, code: error?.code ?? 'recovery_failed' });
    }
    const automaticPublishingRecovery = setInterval(() => {
      recoverAutomaticReviewPublishingOperations({ queue }).catch((error) => console.warn('Automatic review publishing recovery failed', { errorName: error?.name, code: error?.code ?? 'recovery_failed' }));
    }, 60_000);
    automaticPublishingRecovery.unref?.();
    const reviewAiConfig = readAiConfig();
    const openAIConfig = readOpenAIConfig();
    const ai = createReviewGemini(reviewAiConfig, await queue.getBackend().client);
    const imageGenerator = createOpenAIImageGenerationService({ config: openAIConfig });
    console.info('Review suggestion worker configuration', { model: reviewAiConfig.model, geminiKeyConfigured: Boolean(reviewAiConfig.apiKey), openAIImageModel: openAIConfig.imageModel, openAIImageKeyConfigured: Boolean(openAIConfig.apiKey) });
    await configureReviewPollingSafely();
    try {
      const scheduler = await getReviewPollingSchedulerMetadata();
      if (scheduler) console.info('Review polling scheduler metadata', scheduler);
      else console.info('Review polling scheduler metadata unavailable', { schedulerId: 'review-polling', reason: 'not_found' });
    } catch (error) {
      console.warn('Review polling scheduler metadata unavailable', { schedulerId: 'review-polling', errorName: error?.name, code: error?.code ?? 'scheduler_metadata_unavailable' });
    }
    const googleConfig = readGoogleConfig();
    const googleConnection = googleConfig ? createGoogleConnectionService(googleConfig) : null;
    const instagramConnection = metaConfig?.enabled ? createInstagramConnectionService({ config: metaConfig }) : null;
    const instagramDriveMedia = googleConnection ? createInstagramDriveMediaService({ connectionService: googleConnection }) : null;
    const instagramRecoveryScheduler = instagramConnection ? setInterval(() => {
      recoverStaleInstagramPublications({ enqueue: enqueueInstagramPublication }).then((result) => {
        if (result.recovered) console.warn('Instagram stale publication recovery completed', { recovered: result.recovered, queue: queueName });
      }).catch((error) => console.error('Instagram stale publication recovery failed', { errorName: error?.name, code: error?.code ?? 'instagram_recovery_failed' }));
    }, 60_000) : null;
    instagramRecoveryScheduler?.unref?.();
    if (instagramConnection) await recoverStaleInstagramPublications({ enqueue: enqueueInstagramPublication }).catch((error) => console.error('Instagram startup recovery failed', { errorName: error?.name, code: error?.code ?? 'instagram_recovery_failed' }));
    const googleDriveMedia = googleConnection ? createGoogleDriveMediaService({ connectionService: googleConnection }) : null;
    const brandingLoader = googleConnection
      ? createWorkspaceBrandingService({ assetService: createGoogleDriveMediaAssetService({ connectionService: googleConnection }) }).loadForGeneration
      : null;
    if (googleConnection) googleConnection.mediaService = googleDriveMedia;
    const weeklyCrossPublisher = instagramConnection && googleDriveMedia
      ? createGoogleInstagramCrossPublishService({ assetModel: GoogleDriveMedia, assetReadyStatuses: ['AVAILABLE', 'RESERVED'], allowUnknownSize: true, driveMediaService: googleDriveMedia })
      : null;
    const redisClient = await queue.getBackend().client;
    const monthlyReportService = createMonthlyAnalyticsReportService({ connectionService: googleConnection });
    const monthlyReportScheduler = startMonthlyReportScheduler({ run: () => enqueuePreviousMonthReports({ queue }), logger: console });
    console.info('Monthly analytics report scheduler initialized', { intervalMs: Number(process.env.MONTHLY_REPORT_INTERVAL_MS || 60 * 60 * 1000) });
    const recoverAllGooglePostWorkspaces = createGooglePostRecoveryRunner({ googleConnection, redisClient, recover: (options) => recoverStaleGooglePostOperations({ ...options, queue }) });
    const generationService = createGooglePostGenerationService({ gemini: ai, imageGenerator, driveMediaService: googleDriveMedia, brandingLoader, settingsModel: WorkspaceAISettings, usageModel: AIGenerationUsage, generationLimits: openAIConfig, businessContextLoader: createGooglePostProfileContextLoader({ connectionService: googleConnection, profileClient: googleBusinessProfileClient }), keywordContextLoader: createGooglePostKeywordContextLoader({ connectionService: googleConnection, performanceClient: googlePerformanceClient }) });
    const postGenerationIntervalMs = googlePostSchedulerIntervalMs();
    const postSchedulers = initializeGooglePostSchedulers({
      googleConnection,
      redisClient,
      recover: recoverAllGooglePostWorkspaces,
      generationIntervalMs: postGenerationIntervalMs,
      generate: () => runWeeklyGooglePostGeneration({ gemini: ai, redis: redisClient, generationService, intervalMs: postGenerationIntervalMs, crossPublisher: weeklyCrossPublisher, mediaService: googleDriveMedia }),
    });
    const postRecoveryScheduler = postSchedulers.recovery;
    const postGenerationScheduler = postSchedulers.generation;
    const oneTimePostScheduler = startOneTimeGooglePostScheduleScheduler({ run: () => runOneTimeGooglePostScheduleRecovery({ generationService, scheduleAction: undefined, crossPublisher: weeklyCrossPublisher, mediaService: googleDriveMedia }) });
    const managementTaskScheduler = startManagementTaskScheduler({ timeZone: process.env.MANAGEMENT_TASK_TIMEZONE || 'UTC' });
    console.info('Management task scheduler initialized', { intervalMs: 60 * 60 * 1000 });
    const worker = new Worker(queueName, async (job, token) => {
      if (job.name === 'REVIEW_PROCESSING' || job.name === REVIEW_DRAFT_BACKFILL) {
        console.info('Review draft job received', { jobId: job.id, jobName: job.name, workspace: String(job.data?.workspace), accountId: job.data?.accountId, locationId: job.data?.locationId, reviewId: job.data?.reviewId ?? job.data?.googleReviewId });
        try {
          const result = await processReviewDraftJob(job, token, { ai });
          console.info('Review draft job completed', { jobId: job.id, jobName: job.name, workspace: String(job.data?.workspace), status: result?.status, reasonCode: result?.reasonCode, generated: result?.generated, failed: result?.failed, skipped: result?.skipped, remaining: result?.remaining });
          return result;
        } catch (error) {
          if (error?.name === 'DelayedError') {
            console.info('Review draft job delayed', { jobId: job.id, jobName: job.name, workspace: String(job.data?.workspace), reasonCode: 'retry_scheduled' });
            throw error;
          }
          const safeMessage = String(error?.message ?? 'review draft job failed').replace(/https?:\/\/[^\s]+/gi, '[endpoint]').replace(/bearer\s+[^\s]+/gi, 'Bearer [redacted]').slice(0, 240);
          console.error('Review draft job failed', { jobId: job.id, jobName: job.name, workspace: String(job.data?.workspace), errorName: error?.name, errorMessage: safeMessage, code: error?.code ?? 'review_draft_job_failed' });
          throw error;
        }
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
          console.info('Review-sync job processing completed', { jobId: job.id, jobName: job.name, status: result?.status, reasonCode: result?.reasonCode ?? result?.code, diagnosticCode: result?.diagnosticCode, pagesFetched: result?.pagesFetched, skippedReviewCount: result?.skippedReviewCount, totalFetched: result?.totalFetched ?? 0, createdCount: result?.createdCount ?? 0, updatedCount: result?.updatedCount ?? 0, unchangedCount: result?.unchangedCount ?? 0 });
          return result;
        } catch (error) {
          const safeMessage = String(error?.message ?? 'review sync job failed').replace(/https?:\/\/[^\s]+/gi, '[endpoint]').replace(/bearer\s+[^\s]+/gi, 'Bearer [redacted]').slice(0, 240);
          console.error('Review-sync job processing failed', { jobId: job.id, jobName: job.name, errorName: error?.name, errorMessage: safeMessage, code: error?.code ?? 'review_sync_failed' });
          throw error;
        }
      }
      if (job.name === 'AUTOMATIC_REVIEW_PUBLISH_PREPARE') {
        const d = job.data;
        console.info('Automatic review publishing preparation received', { jobId: job.id, workspace: String(d.workspace), reviewId: String(d.googleReviewId), draftId: String(d.draftId) });
        const connectionScope = d.connectionId ? { googleConnection: d.connectionId } : {};
        const review = await GoogleReview.findOne({ _id: d.googleReviewDocumentId, reviewId: d.googleReviewId, workspace: d.workspace, accountId: d.accountId, locationId: d.locationId, ...connectionScope }).lean();
        const draft = await ReviewReplyDraft.findOne({ _id: d.draftId, workspace: d.workspace, reviewId: d.googleReviewId, accountId: d.accountId, locationId: d.locationId, ...connectionScope }).lean();
        const settings = await WorkspaceAISettings.findOne({ workspace: d.workspace }).lean();
        if (!review || !draft || !settings?.automaticRepliesEnabled || settings.reviewReplyMode !== 'AUTOMATIC' || settings.consentStatus !== 'GRANTED' || settings.consentVersion !== 'v1') {
          const result = { status: 'BLOCKED', reasonCode: 'workspace_not_opted_in' };
          await AutomaticReviewReplyProcessing.updateOne({ workspace: d.workspace, accountId: d.accountId, locationId: d.locationId, reviewId: d.googleReviewId, draft: d.draftId }, { $set: { status: 'PREPARATION_BLOCKED', reasonCode: result.reasonCode, updatedAt: new Date() } }).catch(() => {});
          console.info('Automatic review publishing preparation blocked', { jobId: job.id, workspace: String(d.workspace), reviewId: String(d.googleReviewId), draftId: String(d.draftId), reasonCode: result.reasonCode, reviewFound: Boolean(review), draftFound: Boolean(draft) });
          return result;
        }
        const operation = await reserveAutomaticPublishingOperation({ workspace: d.workspace, googleConnection: review.googleConnection, accountId: review.accountId, locationId: review.locationId, reviewId: review.reviewId, draft: draft._id, policyVersion: d.policyVersion ?? 'v1' }, { owner: 'automatic-preparation', incrementAttempt: false });
        if (!operation) { await AutomaticReviewReplyProcessing.updateOne({ workspace: d.workspace, accountId: d.accountId, locationId: d.locationId, reviewId: d.googleReviewId, draft: d.draftId }, { $set: { status: 'PUBLISHING_QUEUED', reasonCode: 'operation_duplicate', updatedAt: new Date() } }).catch(() => {}); console.info('Automatic review publishing preparation deduplicated', { jobId: job.id, workspace: String(d.workspace), reviewId: String(d.googleReviewId), draftId: String(d.draftId) }); return { status: 'DUPLICATE' }; }
        await AutomaticReviewPublishingOperation.updateOne({ _id: operation._id }, { $set: { status: 'READY' }, $unset: { reservationToken: 1, reservationExpiresAt: 1 } });
        const executionJob = await enqueueAutomaticPublishingExecution({ operationId: operation._id, workspace: d.workspace });
        if (!executionJob) { await AutomaticReviewReplyProcessing.updateOne({ workspace: d.workspace, accountId: d.accountId, locationId: d.locationId, reviewId: d.googleReviewId, draft: d.draftId }, { $set: { status: 'PUBLISHING_BLOCKED', reasonCode: 'publishing_queue_unavailable', updatedAt: new Date() } }).catch(() => {}); return { status: 'BLOCKED', reasonCode: 'publishing_queue_unavailable' }; }
        await AutomaticReviewReplyProcessing.updateOne({ workspace: d.workspace, accountId: d.accountId, locationId: d.locationId, reviewId: d.googleReviewId, draft: d.draftId }, { $set: { status: 'PUBLISHING_QUEUED', reasonCode: 'publishing_queued', updatedAt: new Date() } }).catch(() => {});
        console.info('Automatic review publishing operation ready', { jobId: job.id, operationId: String(operation._id), workspace: String(d.workspace), reviewId: String(d.googleReviewId), draftId: String(d.draftId) });
        return { status: 'READY', operationId: operation._id };
      }
      if (job.name === 'AUTOMATIC_REVIEW_PUBLISH') {
        if (!googleConnection) console.warn('Automatic review publishing connection unavailable', { jobId: job.id, operationId: String(job.data.operationId), workspace: String(job.data.workspace), reasonCode: 'google_not_configured' });
        console.info('Automatic review publishing execution received', { jobId: job.id, operationId: String(job.data.operationId), workspace: String(job.data.workspace) });
        let result;
        try { result = await publishAutomaticReviewReply({ operationId: job.data.operationId, workspaceId: job.data.workspace, connectionService: googleConnection }); }
        catch (error) {
          if (error?.safeRetry && Number(job.data.attempt ?? 0) < 2) {
            const retry = await enqueueAutomaticPublishingExecution({ operationId: job.data.operationId, workspace: job.data.workspace, attempt: Number(job.data.attempt ?? 0) + 1, delay: 30_000 });
            result = { status: 'FAILED', reasonCode: 'confirmed_safe_retry_queued', retryJobId: retry?.id };
          } else throw error;
        }
        const operation = await AutomaticReviewPublishingOperation.findOne({ _id: job.data.operationId, workspace: job.data.workspace }).select('accountId locationId reviewId draft').lean().catch(() => null);
        if (operation) await AutomaticReviewReplyProcessing.updateOne({ workspace: job.data.workspace, accountId: operation.accountId, locationId: operation.locationId, reviewId: operation.reviewId, draft: operation.draft }, { $set: { status: result?.status === 'PUBLISHED' ? 'PUBLISHED' : ['BLOCKED', 'DISABLED'].includes(result?.status) ? 'PUBLISHING_BLOCKED' : result?.status === 'FAILED' ? 'PUBLISHING_FAILED' : 'PUBLISHING', reasonCode: result?.reasonCode ?? result?.status?.toLowerCase(), updatedAt: new Date() } }).catch(() => {});
        console.info('Automatic review publishing execution completed', { jobId: job.id, operationId: String(job.data.operationId), workspace: String(job.data.workspace), status: result?.status, reasonCode: result?.reasonCode });
        return result;
      }
      if (job.name === 'AUTOMATIC_REVIEW_PUBLISH_RECONCILE') {
        if (!googleConnection) return { status: 'UNCERTAIN', reasonCode: 'google_not_configured' };
        return reconcileUncertainAutomaticReviewReply({ operationId: job.data.operationId, workspaceId: job.data.workspace, connectionService: googleConnection });
      }
      if (job.name === MONTHLY_REPORT_JOB) {
        console.info('Monthly analytics report job received', { jobId: job.id, workspace: String(job.data?.workspace), locationId: job.data?.locationId, month: job.data?.month });
        try {
          const result = await monthlyReportService.generateAndDeliver({ workspaceId: job.data.workspace, connectionId: job.data.connectionId, accountId: job.data.accountId, locationId: job.data.locationId, month: job.data.month });
          console.info('Monthly analytics report job completed', { jobId: job.id, workspace: String(job.data?.workspace), locationId: job.data?.locationId, month: job.data?.month, status: result?.status, reasonCode: result?.reasonCode });
          return result;
        } catch (error) {
          const safeMessage = String(error?.message ?? 'monthly report job failed').replace(/https?:\/\/[^\s]+/gi, '[endpoint]').replace(/bearer\s+[^\s]+/gi, 'Bearer [redacted]').slice(0, 240);
          console.error('Monthly analytics report job failed', { jobId: job.id, workspace: String(job.data?.workspace), locationId: job.data?.locationId, month: job.data?.month, errorName: error?.name, errorMessage: safeMessage, code: error?.code ?? 'monthly_report_failed', retryable: Boolean(error?.retryable) });
          throw error;
        }
      }
      if (job.name === 'AUTOMATIC_REVIEW_PUBLISH_SHADOW') return { status: 'DISABLED', reasonCode: 'shadow_not_implemented' };
      if (job.name === 'POST_PUBLISHED_EMAIL_NOTIFICATION') {
        return deliverPostPublishedEmailNotification(job.data);
      }
      if (job.name === 'INSTAGRAM_PUBLICATION') {
        const identity = { queue: queueName, jobId: job.id, workspace: String(job.data?.workspace), publicationId: String(job.data?.publicationId), attemptsMade: job.attemptsMade };
        console.info('Instagram publication job received', identity);
        const result = await publishInstagramPublication({ publicationId: job.data?.publicationId, workspaceId: job.data?.workspace, connectionService: instagramConnection, driveMediaService: instagramDriveMedia, attempt: job.attemptsMade });
        console.info('Instagram publication job completed', { ...identity, status: result?.status, reasonCode: result?.reasonCode, instagramMediaId: result?.instagramMediaId || result?.publication?.instagramMediaId || null });
        return result;
      }
      if (job.name === 'SEO_AUDIT') {
        const identity = { queue: queueName, jobId: job.id, jobName: job.name, auditId: String(job.data?.auditId), workspace: String(job.data?.workspace), attemptsMade: job.attemptsMade };
        console.info('SEO audit job received', identity);
        try {
          const result = await executeSeoAudit({ auditId: job.data.auditId, workspace: job.data.workspace, attempt: job.attemptsMade });
          console.info('SEO audit job returned', { ...identity, status: result?.status, reasonCode: result?.reasonCode, persistedStatus: result?.audit?.status, pagesCrawled: result?.audit?.pagesCrawled ?? null, renderStatus: result?.audit?.renderStatus ?? null });
          return result;
        } catch (error) {
          console.error('SEO audit job threw', { ...identity, errorName: error?.name, errorCode: error?.code, errorMessage: String(error?.message ?? 'SEO audit job failed').slice(0, 240) });
          throw error;
        }
      }
      if (job.name === 'GOOGLE_POST_RECONCILE') return reconcileGooglePostOperation({ operationId: job.data.operationId, workspaceId: job.data.workspace, connectionService: googleConnection });
      if (job.name === 'GOOGLE_POST_ONE_TIME_GENERATION') {
        return runOneTimeGooglePostScheduleRecovery({ scheduleId: job.data.scheduleId, expectedVersion: job.data.version, generationService, crossPublisher: weeklyCrossPublisher, mediaService: googleDriveMedia });
      }
      if (job.name === 'GOOGLE_POST_WEEKLY_AUTOMATION_TEST') {
        const result = await runWeeklyGooglePostGeneration({
          gemini: ai,
          redis: redisClient,
          generationService,
          workspaceId: job.data.workspace,
          forceRun: true,
          testRunId: job.data.testRunId,
          intervalMs: postGenerationIntervalMs,
          crossPublisher: weeklyCrossPublisher,
          mediaService: googleDriveMedia,
        });
        let testSchedule = null;
        const generatedDraftId = result?.[0]?.draftIds?.[0];
        if (generatedDraftId) {
          const draft = await ContentDraft.findOne({ _id: generatedDraftId, workspace: job.data.workspace, googleConnection: job.data.googleConnection, accountId: job.data.accountId, locationId: job.data.locationId }).lean();
          if (draft) {
            testSchedule = await createWeeklyAutomationTestPublicationSchedule({ workspace: job.data.workspace, googleConnection: job.data.googleConnection, accountId: job.data.accountId, locationId: job.data.locationId, draft, publicationAt: new Date(Date.now() + 5 * 60 * 1000), timezone: job.data.timezone || 'UTC', createdBy: job.data.ownerUserId });
          }
        }
        console.info('Google Post weekly automation test completed', { jobId: job.id, workspace: String(job.data.workspace), testRunId: job.data.testRunId, result: result?.[0]?.status, generated: result?.[0]?.generated, scheduled: result?.[0]?.scheduled, testPublicationScheduleId: testSchedule?.schedule?._id ? String(testSchedule.schedule._id) : undefined, testPublicationDeduplicated: testSchedule?.deduplicated });
        return result;
      }
      if (job.name === 'GOOGLE_POST_WEEKLY_RECOVERY') {
        const result = await recoverDecemberWeeklySlot({ ...job.data, generationService });
        console.info('Google Post weekly recovery completed', { jobId: job.id, workspace: String(job.data.workspace), slotKey: job.data.generationSlotKey, status: result.status, publicationCreated: false, draftId: result.draft?._id ? String(result.draft._id) : undefined });
        return result;
      }
      if (job.name === 'GOOGLE_POST_PUBLICATION' && job.data?.operationId) {
        return executeGooglePostPublicationJob({ job, connectionService: googleConnection });
      }
      if (!job.data?.scheduledActionId) throw new Error('unsupported_job_type');
      const action = await ScheduledAction.findById(job.data.scheduledActionId);
      if (!action || action.status === 'CANCELLED') return { status: 'SKIPPED' };
      if (action.actionType === 'GOOGLE_POST_PUBLICATION') return executeGooglePostPublicationJob({ job, action, connectionService: googleConnection });
      await ScheduledAction.updateOne({ _id: action._id }, { status: 'COMPLETED', completedAt: new Date(), $inc: { attempts: 1 } });
      return { status: 'COMPLETED' };
    }, { connection: redis, concurrency: 1 });
    console.info('GOOGLE_POST_PUBLICATION processor registered', { queue: queueName });
    worker.on('failed', async (job, error) => {
      const safeMessage = String(error?.message ?? 'job failed').replace(/https?:\/\/[^\s]+/gi, '[endpoint]').replace(/bearer\s+[^\s]+/gi, 'Bearer [redacted]').slice(0, 240);
      console.error('Background job failed', { source: 'current_job_failure', jobId: job?.id, name: job?.name, failureStage: job?.name === 'REVIEW_POLLING' ? 'discover_and_enqueue' : 'job_processor', errorName: error?.name, errorMessage: safeMessage, code: error?.code ?? 'job_failed' });
      if (job?.name === 'SEO_AUDIT') {
        console.error('SEO audit BullMQ job failed; lease recovery will reconcile the MongoDB audit', {
          jobId: job.id,
          auditId: String(job.data?.auditId),
          workspace: String(job.data?.workspace),
          attemptsMade: job.attemptsMade,
          errorCode: error?.code ?? 'seo_audit_worker_failure',
        });
      }
      if (job?.name === 'GOOGLE_POST_PUBLICATION' && job?.data?.operationId) {
        const operation = await GooglePostPublicationOperation.findOne({ _id: job.data.operationId, workspace: job.data.workspace }).lean().catch(() => null);
        if (operation?.status === 'PUBLISHING') {
          await GooglePostPublicationOperation.updateOne({ _id: operation._id, workspace: operation.workspace, status: 'PUBLISHING', version: operation.version }, { $set: { status: 'UNCERTAIN', reconciliationStatus: 'WORKER_FAILURE', errorReason: 'worker_processing_failed' } }).catch(() => {});
        }
        if (operation?.status === 'PUBLISHED' || operation?.status === 'BLOCKED' || operation?.status === 'FAILED') {
          await synchronizeScheduledAction({ operation, status: operation.status, googlePostId: operation.googlePostId, errorReason: operation.errorReason, providerStatus: operation.providerStatus });
        }
      } else if (job?.data?.scheduledActionId) {
        await ScheduledAction.updateOne({ _id: job.data.scheduledActionId }, { status: 'FAILED', lastError: 'Scheduled action failed.', $inc: { attempts: 1 } }).catch(() => {});
      }
    });
    worker.on('error', (error) => console.error('BullMQ worker error', { name: error.name, code: error.code ?? 'worker_error', errorMessage: String(error?.message || 'BullMQ worker error').slice(0, 240), runtime: processRuntimeDiagnostics() }));
    await worker.waitUntilReady();
    console.info('BullMQ worker ready', { queue: queueName, concurrency: 1, runtime: processRuntimeDiagnostics() });
    let shutdownPromise;
    const shutdown = (reason = 'signal') => {
      if (shutdownPromise) return shutdownPromise;
      const started = Date.now();
      console.info('Worker shutdown started', { reason, queue: queueName, runtime: processRuntimeDiagnostics() });
      shutdownPromise = (async () => {
        clearInterval(automaticPublishingRecovery); clearInterval(seoAuditScheduler); clearInterval(seoAuditRecoveryScheduler); clearInterval(instagramRecoveryScheduler); postRecoveryScheduler?.stop(); postGenerationScheduler?.stop(); oneTimePostScheduler?.stop(); managementTaskScheduler?.stop(); monthlyReportScheduler?.stop();
        await worker.close();
        console.info('Worker BullMQ consumer closed', { reason, elapsedMs: Date.now() - started, runtime: processRuntimeDiagnostics() });
        await closeSeoBrowser();
        console.info('Worker SEO browser closed', { reason, elapsedMs: Date.now() - started, runtime: processRuntimeDiagnostics() });
        await closeJobQueue();
        await disconnectDatabase();
        console.info('Worker shutdown finished', { reason, elapsedMs: Date.now() - started, runtime: processRuntimeDiagnostics() });
      })().catch((error) => {
        console.error('Worker shutdown failed', { reason, errorName: error?.name, errorCode: error?.code ?? 'worker_shutdown_failed', errorMessage: String(error?.message || 'Worker shutdown failed').slice(0, 240), elapsedMs: Date.now() - started, runtime: processRuntimeDiagnostics() });
      });
      return shutdownPromise;
    };
    process.on('SIGTERM', () => { void shutdown('SIGTERM'); }); process.on('SIGINT', () => { void shutdown('SIGINT'); });
  };
  // Keep importing this module side-effect free for worker-level tests and
  // diagnostics; the production `node worker.js` entry point still runs it.
  if (fileURLToPath(import.meta.url) === process.argv[1]) {
    run().catch(async (error) => {
      console.error('Worker startup failed', { ...formatStartupError(error), runtime: processRuntimeDiagnostics() });
      process.exitCode = 1;
      await Promise.allSettled([closeJobQueue(), disconnectDatabase()]);
    });
  }
}
