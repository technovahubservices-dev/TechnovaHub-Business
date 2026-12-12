import { setTimeout as wait } from 'node:timers/promises';
import { DelayedError } from 'bullmq';
import mongoose from 'mongoose';
import Business from '../models/Business.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import GoogleReview from '../models/GoogleReview.js';
import ReviewProcessingClaim from '../models/ReviewProcessingClaim.js';
import ReviewReplyDraft from '../models/ReviewReplyDraft.js';
import WorkspaceAISettings from '../models/WorkspaceAISettings.js';
import { processAutomaticReviewReply } from './automaticReviewReplyService.js';
import { enqueueAutomaticPublishingPreparation } from './jobQueue.js';
import { isGeminiConfigurationFailure } from './geminiService.js';
import { suggestionBlockReason } from './reviewReplyEligibilityService.js';
import { customJobId, getJobQueue } from './jobQueue.js';

const locationFilter = ({ workspace, accountId, locationId }) => ({ workspace, accountId, locationId });
export const REVIEW_DRAFT_BACKFILL = 'REVIEW_DRAFT_BACKFILL';
const backfillJobId = ({ workspace, accountId, locationId, connectionId, automatic, reviewId }) => customJobId('review-draft-backfill', { workspace, accountId, locationId, connectionId, automatic: Boolean(automatic), reviewId: reviewId ?? null });
const recoverableCodes = ['gemini_rate_limited', 'gemini_timeout', 'gemini_unavailable', 'gemini_busy', 'generation_retryable', 'processing_failed'];
const legacyFailures = ['generation_failed', 'retry_limit_exceeded'];
const batchSize = 5;
const retainResults = { age: 7 * 86400, count: 1000 };
const activeDraftStatuses = new Set(['PENDING', 'GENERATED', 'APPROVED', 'PUBLISHED']);

export function isBackfillCandidate({ status }) {
  return ['MISSING', 'COOLDOWN', 'GENERATION_FAILED'].includes(status);
}

export function linkedReviewLocation(scope) {
  return GoogleLocationLink.exists({
    workspace: scope.workspace,
    googleConnection: scope.connectionId,
    locationResource: `accounts/${scope.accountId}/locations/${scope.locationId}`,
    status: 'linked',
  });
}

export function reviewGenerationState(review, settings, claim, now = new Date(), linkedDraft) {
  const reasonCode = suggestionBlockReason(review, settings);
  if (reasonCode) return { status: 'INELIGIBLE', reasonCode };
  if (claim?.status === 'SKIPPED' && claim.lastErrorCode === 'duplicate_draft') {
    if (linkedDraft && String(linkedDraft.reviewId) !== String(review.reviewId)) return { status: 'INCONSISTENT', reasonCode: 'duplicate_draft_reference_mismatch' };
    if (linkedDraft && activeDraftStatuses.has(linkedDraft.status)) return { status: 'DUPLICATE_DRAFT_GUARDED', reasonCode: 'duplicate_draft' };
    if (!claim.draft || !linkedDraft) return { status: 'INCONSISTENT', reasonCode: 'duplicate_draft_reference_missing' };
    // FAILED and REJECTED drafts are intentionally recoverable.
    if (!['FAILED', 'REJECTED'].includes(linkedDraft.status)) return { status: 'INCONSISTENT', reasonCode: 'duplicate_draft_status_unrecognized' };
  }
  if (claim?.status === 'PROCESSING' && claim.claimExpiresAt > now) return { status: 'GENERATING' };
  if (claim?.status === 'RECOVERABLE' && claim.nextRetryAt > now) {
    return { status: 'COOLDOWN', reasonCode: claim.lastErrorCode, nextRetryAt: claim.nextRetryAt };
  }
  if (['FAILED', 'RECOVERABLE'].includes(claim?.status)) {
    return { status: 'GENERATION_FAILED', reasonCode: claim.lastErrorCode, completedAt: claim.completedAt };
  }
  return { status: 'MISSING' };
}

export async function loadReviewDraftState(scope) {
  const filter = locationFilter(scope);
  const [reviews, drafts, claims, settings] = await Promise.all([
    GoogleReview.find({ ...filter, googleConnection: scope.connectionId }).select('_id reviewId rating reply updateTime').sort('_id').lean(),
    ReviewReplyDraft.find({ ...filter, googleConnection: scope.connectionId }).sort('-createdAt').lean(),
    ReviewProcessingClaim.find({ ...filter, googleConnection: scope.connectionId, operationVersion: 'v1' }).select('reviewId status claimExpiresAt lastErrorCode nextRetryAt completedAt draft').lean(),
    WorkspaceAISettings.findOne({ workspace: scope.workspace }).lean(),
  ]);
  // Failed and rejected drafts are recoverable. Active, approved, published and
  // pending drafts remain duplicate guards.
  const drafted = new Set(drafts.filter((draft) => activeDraftStatuses.has(draft.status)).map((draft) => draft.reviewId));
  const claimsByReview = new Map(claims.map((claim) => [claim.reviewId, claim]));
  const draftsById = new Map(drafts.map((draft) => [String(draft._id), draft]));
  const undrafted = reviews.filter((review) => !drafted.has(review.reviewId)).map((review) => {
    const claim = claimsByReview.get(review.reviewId);
    const linkedDraft = claim?.draft ? draftsById.get(String(claim.draft)) : undefined;
    return { review, ...reviewGenerationState(review, settings, claim, new Date(), linkedDraft) };
  });
  return { drafts, undrafted, enabled: settings?.aiDraftGenerationEnabled !== false };
}

export async function enqueueReviewDraftBackfill(scope, queue) {
  const q = queue ?? await getJobQueue();
  if (!q) return null;
  const jobId = backfillJobId(scope);
  const options = {
    attempts: 4, backoff: { type: 'exponential', delay: 5000 },
    removeOnComplete: retainResults, removeOnFail: retainResults,
  };
  if (scope.automatic) {
    return q.add(REVIEW_DRAFT_BACKFILL, scope, {
      ...options, deduplication: { id: jobId, keepLastIfActive: true },
    });
  }
  const existing = await q.getJob(jobId);
  if (!existing) return q.add(REVIEW_DRAFT_BACKFILL, scope, { ...options, jobId });
  const state = await existing.getState();
  if (['completed', 'failed'].includes(state)) {
    try {
      await existing.retry(state, { resetAttemptsMade: true, resetAttemptsStarted: true });
    } catch (error) {
      const current = await q.getJob(jobId);
      if (!current || await current.getState() === state) throw error;
      return current;
    }
  }
  return existing;
}

export async function reviewDraftBackfillState(scope, queue) {
  queue ??= await getJobQueue();
  if (!queue) return null;
  const scopeId = backfillJobId(scope);
  const jobId = scope.automatic ? await queue.getDeduplicationJobId(scopeId) : scopeId;
  const job = jobId ? await queue.getJob(jobId) : null;
  if (!job) return null;
  const state = await job.getState();
  const progress = job.attemptsStarted ? job.progress : null;
  const result = state === 'completed' ? job.returnvalue : null;
  return {
    jobId: job.id, state, progress, result,
    ...(state === 'failed' ? { reasonCode: 'backfill_processing_failed' } : {}),
  };
}

function candidate(item, scope, startedAt) {
  if (scope.reviewId && item.review.reviewId !== scope.reviewId) return false;
  if (item.status === 'GENERATING') return true;
  if (!isBackfillCandidate(item)) return false;
  if (item.status !== 'GENERATION_FAILED' || recoverableCodes.includes(item.reasonCode)) return true;
  if (scope.automatic) return legacyFailures.includes(item.reasonCode) || item.review.updateTime > item.completedAt;
  return !item.completedAt || item.completedAt < startedAt;
}

export async function queueSyncedReviewDrafts(scope) {
  if (mongoose.connection.readyState !== 1) return;
  const { workspace, connectionId, accountId, locationId } = scope;
  const automaticScope = { workspace: String(workspace), connectionId: String(connectionId), accountId, locationId, automatic: true };
  const context = { workspace: automaticScope.workspace, connectionId: String(connectionId), accountId, locationId, totalFetched: scope.totalFetched ?? null };
  console.info('Review draft recovery started', context);
  try {
    const { undrafted, drafts } = await loadReviewDraftState(automaticScope);
    const inconsistent = undrafted.filter((item) => item.status === 'INCONSISTENT');
    if (inconsistent.length) console.warn('Review draft recovery found unresolved duplicate-draft references', { ...context, count: inconsistent.length, reviewIds: inconsistent.slice(0, 20).map((item) => String(item.review.reviewId)) });
    const candidates = undrafted.filter((item) => candidate(item, automaticScope));
    console.info('Review draft recovery unanswered reviews discovered', { ...context, withoutDraft: candidates.length });
    if (candidates.length) {
      try { const job = await enqueueReviewDraftBackfill(automaticScope); console.info('Review draft recovery backfill enqueue result', { ...context, queued: Boolean(job), jobId: job?.id ?? null }); }
      catch (error) { console.warn('Review draft recovery backfill enqueue failed', { ...context, code: error?.code ?? 'backfill_enqueue_failed' }); }
    }
    const settings = await WorkspaceAISettings.findOne({ workspace }).lean();
    if (settings?.automaticRepliesEnabled === true && settings.reviewReplyMode === 'AUTOMATIC' && settings.consentStatus === 'GRANTED' && settings.consentVersion === 'v1') {
      const reviews = await GoogleReview.find({ ...locationFilter(automaticScope), googleConnection: connectionId, reply: null }).select('_id reviewId').lean();
      const reviewIds = new Set(reviews.map((review) => review.reviewId));
      const generated = drafts.filter((item) => item.status === 'GENERATED' && reviewIds.has(item.reviewId));
      console.info('Review draft recovery generated drafts discovered', { ...context, generated: generated.length });
      let enqueued = 0;
      for (const draft of generated) {
        try { const job = await enqueueAutomaticPublishingPreparation({ workspace, connectionId, accountId, locationId, googleReviewId: draft.reviewId, googleReviewDocumentId: reviews.find((review) => review.reviewId === draft.reviewId)._id, draftId: draft._id, policyVersion: 'v1' }); if (job) enqueued += 1; console.info('Review draft recovery preparation enqueue result', { ...context, reviewId: String(draft.reviewId), draftId: String(draft._id), queued: Boolean(job), jobId: job?.id ?? null }); }
        catch (error) { console.warn('Review draft recovery preparation enqueue failed', { ...context, reviewId: String(draft.reviewId), draftId: String(draft._id), code: error?.code ?? 'preparation_enqueue_failed' }); }
      }
      console.info('Review draft recovery preparation jobs enqueued', { ...context, generated: generated.length, enqueued });
    } else console.info('Review draft recovery generated drafts skipped', { ...context, reasonCode: 'automatic_mode_or_consent_not_ready' });
    console.info('Review draft recovery completed', context);
  } catch (error) {
    console.warn('Review draft recovery failed', { ...context, stage: 'recovery_lookup_or_persistence', code: error?.code ?? 'recovery_failed' });
  }
}

export async function backfillReviewDrafts(scope, {
  userId = scope.userId, processReview = processAutomaticReviewReply, pause = wait,
  progress = {}, onProgress = async () => {}, ai,
} = {}) {
  if (!await linkedReviewLocation(scope)) return { status: 'SKIPPED', reasonCode: 'location_not_linked' };
  const startedAt = progress.startedAt ? new Date(progress.startedAt) : new Date();
  const { undrafted, enabled } = await loadReviewDraftState(scope);
  if (!enabled) return { status: 'SKIPPED', reasonCode: 'ai_generation_disabled' };
  const inconsistencies = undrafted.filter((item) => item.status === 'INCONSISTENT');
  const candidates = undrafted.filter((item) => candidate(item, scope, startedAt));
  const counts = {
    startedAt: startedAt.toISOString(),
    generated: progress.generated ?? 0, failed: progress.failed ?? 0, skipped: progress.skipped ?? 0,
    remaining: candidates.length,
    inconsistentCount: inconsistencies.length,
    ...(inconsistencies.length ? { inconsistencyReviewIds: inconsistencies.slice(0, 20).map((item) => String(item.review.reviewId)) } : {}),
    reasonCounts: { ...(progress.reasonCounts ?? {}) },
    ...(progress.lastFailureCode ? { lastFailureCode: progress.lastFailureCode } : {}),
  };
  counts.total = Math.max(progress.total ?? 0, counts.generated + counts.failed + counts.skipped + counts.remaining);
  counts.skipped = counts.total - counts.generated - counts.failed - counts.remaining;
  await onProgress(counts);
  const ready = candidates.filter(({ status }) => !['COOLDOWN', 'GENERATING'].includes(status));
  for (const [index, { review }] of ready.slice(0, batchSize).entries()) {
    if (index) await pause(1000);
    const result = await processReview({
      reviewId: review._id,
      workspaceId: scope.workspace,
      userId,
      connectionId: scope.connectionId,
      draftOnly: !scope.automatic,
      ai,
    });
    if (result.status === 'DEFERRED') {
      counts.reasonCounts[result.reasonCode ?? 'processing_claim_active'] = (counts.reasonCounts[result.reasonCode ?? 'processing_claim_active'] ?? 0) + 1;
      return { ...counts, status: 'WAITING', reasonCode: result.reasonCode ?? 'processing_claim_active', nextRetryAt: result.retryAt ?? new Date(Date.now() + 5000) };
    }
    if (result.retryable) return { ...counts, status: 'WAITING', reasonCode: result.reasonCode, nextRetryAt: result.nextRetryAt };
    const resultStatus = result.status ?? 'SKIPPED_INELIGIBLE';
    const resultReason = result.reasonCode ?? resultStatus.toLowerCase();
    counts.reasonCounts[resultReason] = (counts.reasonCounts[resultReason] ?? 0) + 1;
    console.info('Review draft backfill review processed', {
      workspace: String(scope.workspace), connectionId: String(scope.connectionId),
      accountId: String(scope.accountId), locationId: String(scope.locationId),
      reviewId: String(review.reviewId), status: resultStatus, reasonCode: resultReason,
    });
    if (resultStatus === 'SKIPPED_DUPLICATE') {
      counts.skipped += 1;
      counts.remaining -= 1;
      await onProgress(counts);
      continue;
    }
    if (resultStatus === 'GENERATED') counts.generated += 1;
    else if (resultStatus === 'GENERATION_FAILED') {
      counts.failed += 1;
      counts.lastFailureCode = resultReason;
    } else counts.skipped += 1;
    counts.remaining -= 1;
    await onProgress(counts);
    if (isGeminiConfigurationFailure(result.reasonCode)) return { ...counts, status: 'STOPPED', reasonCode: result.reasonCode };
  }
  if (counts.remaining > 0) {
    const waiting = candidates.filter(({ status }) => status === 'COOLDOWN')
      .sort((a, b) => new Date(a.nextRetryAt) - new Date(b.nextRetryAt))[0];
    const otherWork = ready.length > batchSize || candidates.some(({ status }) => status === 'GENERATING');
    if (!otherWork && waiting) return { ...counts, status: 'WAITING', reasonCode: waiting.reasonCode, nextRetryAt: waiting.nextRetryAt };
    return { ...counts, status: 'CONTINUING', nextRetryAt: new Date(Date.now() + 1000) };
  }
  return inconsistencies.length
    ? { ...counts, status: 'INCONSISTENT', reasonCode: 'duplicate_draft_reference_missing' }
    : { ...counts, status: 'COMPLETED' };
}

export async function processReviewDraftJob(job, token, { ai, processReview, pause } = {}) {
  job.opts.removeOnComplete = retainResults;
  job.opts.removeOnFail = retainResults;
  let scope = job.data;
  if (job.name === 'REVIEW_PROCESSING') {
    const review = await GoogleReview.findOne({
      _id: scope.googleReviewDocumentId, workspace: scope.workspace, accountId: scope.accountId,
      locationId: scope.locationId, reviewId: scope.googleReviewId,
    }).select('googleConnection').lean();
    if (!review) return { status: 'SKIPPED', reasonCode: 'review_not_found' };
    scope = { ...scope, connectionId: String(review.googleConnection), reviewId: scope.googleReviewId };
  }
  const business = await Business.findById(scope.workspace).select('owner').lean();
  if (!business) return { status: 'SKIPPED', reasonCode: 'workspace_not_found' };
  const continuation = job.attemptsStarted > 1 ? job.progress : {};
  const result = await backfillReviewDrafts(scope, {
    userId: business.owner, ai, processReview, pause, progress: continuation,
    onProgress: (progress) => job.updateProgress({ ...progress }),
  });
  await job.updateProgress(result);
  if (['WAITING', 'CONTINUING'].includes(result.status)) {
    await job.moveToDelayed(Math.max(Date.now() + 500, new Date(result.nextRetryAt).getTime()), token);
    throw new DelayedError();
  }
  return result;
}
