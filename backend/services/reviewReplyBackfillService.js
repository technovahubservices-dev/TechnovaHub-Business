import { setTimeout as wait } from 'node:timers/promises';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import GoogleReview from '../models/GoogleReview.js';
import ReviewProcessingClaim from '../models/ReviewProcessingClaim.js';
import ReviewReplyDraft from '../models/ReviewReplyDraft.js';
import WorkspaceAISettings from '../models/WorkspaceAISettings.js';
import { processAutomaticReviewReply } from './automaticReviewReplyService.js';
import { suggestionBlockReason } from './reviewReplyEligibilityService.js';
import { getJobQueue } from './jobQueue.js';

const locationFilter = ({ workspace, accountId, locationId }) => ({ workspace, accountId, locationId });
const backfillJobId = ({ workspace, accountId, locationId, connectionId }) => `review-draft-backfill-${workspace}-${accountId.length}-${accountId}-${locationId}-${connectionId}`;
const retryableCodes = ['gemini_rate_limited', 'gemini_timeout', 'gemini_unavailable', 'generation_retryable'];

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

export function reviewGenerationState(review, settings, claim, now = new Date()) {
  const reasonCode = suggestionBlockReason(review, settings);
  if (reasonCode) return { status: 'INELIGIBLE', reasonCode };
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
    GoogleReview.find({ ...filter, googleConnection: scope.connectionId }).select('_id reviewId rating reply').sort('_id').lean(),
    ReviewReplyDraft.find(filter).sort('-createdAt').lean(),
    ReviewProcessingClaim.find({ ...filter, operationVersion: 'v1' }).select('reviewId status claimExpiresAt lastErrorCode nextRetryAt completedAt').lean(),
    WorkspaceAISettings.findOne({ workspace: scope.workspace }).lean(),
  ]);
  const drafted = new Set(drafts.map((draft) => draft.reviewId));
  const claimsByReview = new Map(claims.map((claim) => [claim.reviewId, claim]));
  const undrafted = reviews.filter((review) => !drafted.has(review.reviewId)).map((review) => ({
    review, ...reviewGenerationState(review, settings, claimsByReview.get(review.reviewId)),
  }));
  return { drafts, undrafted, enabled: settings?.aiDraftGenerationEnabled !== false };
}

export async function enqueueReviewDraftBackfill(scope, queue) {
  const q = queue ?? await getJobQueue();
  if (!q) return null;
  return q.add('REVIEW_DRAFT_BACKFILL', scope, {
    jobId: backfillJobId(scope),
    attempts: 5,
    backoff: { type: 'exponential', delay: 60_000 },
    removeOnComplete: true,
    removeOnFail: true,
  });
}

export async function reviewDraftBackfillState(scope) {
  const queue = await getJobQueue();
  if (!queue) return null;
  const job = await queue.getJob(backfillJobId(scope));
  return job ? job.getState() : null;
}

export function throwOnRetryableGeneration(result) {
  if (result.retryable) throw new Error(result.reasonCode);
  return result;
}

export async function backfillReviewDrafts(scope, { processReview = processAutomaticReviewReply, pause = wait, queuedAt = new Date() } = {}) {
  if (!await linkedReviewLocation(scope)) return { status: 'SKIPPED', reasonCode: 'location_not_linked' };
  const { undrafted } = await loadReviewDraftState(scope);
  const cooling = undrafted.find((item) => item.status === 'COOLDOWN');
  if (cooling) throwOnRetryableGeneration({ retryable: true, reasonCode: cooling.reasonCode || 'generation_cooldown' });
  let generated = 0;
  let failed = 0;
  // A fresh backfill can recover legacy failures with generic error codes.
  // A queue retry skips permanent failures already attempted by this batch.
  const candidates = undrafted.filter((item) => isBackfillCandidate(item)
    && (!(item.completedAt >= queuedAt) || retryableCodes.includes(item.reasonCode)));
  for (const [index, { review }] of candidates.entries()) {
    if (index) await pause(1000);
    const result = throwOnRetryableGeneration(await processReview({
      reviewId: review._id,
      workspaceId: scope.workspace,
      userId: scope.userId,
      connectionId: scope.connectionId,
      draftOnly: true,
    }));
    if (result.status === 'GENERATED') generated += 1;
    if (result.status === 'GENERATION_FAILED') failed += 1;
    if (result.reasonCode === 'gemini_configuration') break;
  }
  return { status: 'COMPLETED', generated, failed };
}
