import GoogleReview from '../models/GoogleReview.js';
import WorkspaceAISettings from '../models/WorkspaceAISettings.js';
import ReviewReplyDraft from '../models/ReviewReplyDraft.js';
import AutomaticReviewReplyProcessing from '../models/AutomaticReviewReplyProcessing.js';
import { evaluateReviewEligibility, suggestionBlockReason } from './reviewReplyEligibilityService.js';
import { createGeminiService, geminiFailure } from './geminiService.js';
import { readAiConfig } from '../config/ai.js';
import { notifySafely } from './notificationService.js';
import { acquireReviewProcessingClaimResult, finishReviewProcessingClaim, releaseReviewProcessingClaim, renewReviewProcessingClaim } from './reviewProcessingClaimService.js';
import { enqueueAutomaticPublishingPreparation } from './jobQueue.js';

export const GENERATION_COOLDOWN_MS = 30_000;
const activeDraftStatuses = ['PENDING', 'GENERATED', 'APPROVED', 'PUBLISHED'];
const persistProcessing = async (processing, status, reasonCode) => {
  if (!processing?._id) return;
  await AutomaticReviewReplyProcessing.updateOne({ _id: processing._id }, { $set: { status, reasonCode, updatedAt: new Date() } }).catch(() => {});
};
export function buildReviewReplyPrompt({ review, settings }) {
  const reviewText = review.reviewText?.trim() || '';
  const feedback = reviewText
    ? `Review feedback: "${reviewText}". Read the feedback and address its specific points. Acknowledge constructive criticism politely and without defensiveness.`
    : 'This review contains a rating only and no written feedback. Thank the reviewer for their support without mentioning stars, the rating value, or anything they experienced.';
  const businessContext = settings?.businessContext?.trim().slice(0, 2000) || '';
  return `Write a concise, natural, professional and friendly public reply on behalf of the business to a Google Business Profile review. Return only a JSON object with a content string. ${feedback} For rating-only reviews, use a warm, simple acknowledgement such as "Thank you for choosing the business" and vary sentence openings. Never use a star-rating thank-you formula or repetitive rating-template wording. For written reviews, respond to the specific feedback, including constructive criticism when present, without defensiveness. Do not overstate, advertise, or use repetitive thank-you templates. Never invent customer experiences, services, events, outcomes, or facts. Use only details present in the review or approved business context. Rating: ${review.rating}. Tone: ${settings?.replyTone || 'FRIENDLY'}. ${businessContext ? `Approved business context: ${businessContext}.` : ''} Keep the reply under 1500 characters.`;
}
const parseReply = (raw) => { try { const parsed = JSON.parse(raw); return typeof parsed.content === 'string' ? parsed.content.trim() : ''; } catch { return String(raw ?? '').trim(); } };
const validateReply = (value) => {
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  if (!normalized || normalized.length > 1500) return null;
  if (/(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|bearer\s+[a-z0-9._-]+)/i.test(normalized)) return null;
  return normalized;
};
export async function processAutomaticReviewReply({ reviewId, workspaceId, userId, connectionId, mode = 'DRY_RUN', draftOnly = false, ai = createGeminiService(readAiConfig()), notify = notifySafely, enqueuePreparation = enqueueAutomaticPublishingPreparation }) {
  if (mode !== 'DRY_RUN' && mode !== 'DISABLED') return { status: 'SKIPPED_INELIGIBLE', reasonCode: 'unsupported_mode' };
  const review = await GoogleReview.findOne({ _id: reviewId, workspace: workspaceId, ...(connectionId ? { googleConnection: connectionId } : {}) }).lean();
  if (!review) return { status: 'SKIPPED_INELIGIBLE', reasonCode: 'review_not_found' };
  if (review.workspace && String(review.workspace) !== String(workspaceId)) return { status: 'SKIPPED_INELIGIBLE', reasonCode: 'workspace_mismatch' };
  const settings = await WorkspaceAISettings.findOne({ workspace: workspaceId }).lean();
  if (settings && settings.aiDraftGenerationEnabled === false) {
    await AutomaticReviewReplyProcessing.create({ workspace: workspaceId, accountId: review.accountId, locationId: review.locationId, reviewId: review.reviewId, mode, status: 'SKIPPED_INELIGIBLE', reasonCode: 'ai_generation_disabled' });
    return { eligible: false, draftEligible: false, automaticEligible: false, workspaceId, reviewId: review.reviewId, status: 'SKIPPED_INELIGIBLE', reasonCode: 'ai_generation_disabled' };
  }
  const scope = { workspace: workspaceId, accountId: review.accountId, locationId: review.locationId, reviewId: review.reviewId };
  const draftScope = { ...scope, googleConnection: review.googleConnection };
  const findDraft = () => ReviewReplyDraft.findOne({ ...draftScope, status: { $in: activeDraftStatuses } }).sort('-createdAt').lean();
  const draft = await findDraft();
  const decision = evaluateReviewEligibility({ workspaceId, review, settings, existingDraft: draft });
  const suggestions = draftOnly || decision.reasonCode === 'automation_disabled'
    || (decision.reasonCode === 'empty_review' && settings?.reviewReplyMode === 'SUGGESTIONS_ONLY');
  const blocked = suggestionBlockReason(review, settings);
  if (draft || mode === 'DISABLED' || blocked || (!suggestions && !decision.eligible)) {
    const reasonCode = mode === 'DISABLED' ? 'processing_disabled' : blocked || (draft ? 'already_processed' : decision.reasonCode);
    await AutomaticReviewReplyProcessing.create({ ...scope, mode, status: 'SKIPPED_INELIGIBLE', reasonCode });
    return { ...decision, status: 'SKIPPED_INELIGIBLE', reasonCode, ...(draft ? { draftId: draft._id } : {}) };
  }
  const identity = { ...scope, googleConnection: review.googleConnection, operationVersion: 'v1' };
  const claimResult = await acquireReviewProcessingClaimResult(identity, { owner: String(userId) });
  const claim = claimResult.claim;
  if (!claim) {
    if (claimResult.contention) return { ...decision, status: 'DEFERRED', reasonCode: 'processing_claim_active', retryAt: claimResult.retryAt };
    return { ...decision, status: 'SKIPPED_DUPLICATE', reasonCode: 'duplicate_processing' };
  }
  try {
    const existing = await findDraft();
    if (existing) {
      await finishReviewProcessingClaim(claim, 'SKIPPED', { lastErrorCode: 'duplicate_draft', draft: existing._id });
      return { ...decision, status: 'SKIPPED_DUPLICATE', reasonCode: 'duplicate_processing', draftId: existing._id };
    }
    const prompt = buildReviewReplyPrompt({ review, settings });
    let content;
    try { content = validateReply(parseReply(await ai.generate(prompt))); if (!content) throw Object.assign(new Error('invalid_generation'), { code: 'invalid_generation' }); }
    catch (error) {
      if (error?.code === 'review_gemini_gate_unavailable') throw error;
      const { code, retryable = false, deferred, nextRetryAt: scheduled } = geminiFailure(error);
      const nextRetryAt = retryable ? scheduled ?? new Date(Date.now() + Math.max(GENERATION_COOLDOWN_MS, error.retryDelayMs || 0)) : undefined;
      await finishReviewProcessingClaim(claim, retryable ? 'RECOVERABLE' : 'FAILED', { lastErrorCode: code, ...(nextRetryAt ? { nextRetryAt } : {}) });
      if (!deferred) await AutomaticReviewReplyProcessing.create({ ...scope, mode, status: 'GENERATION_FAILED', reasonCode: code });
      return { ...decision, status: 'GENERATION_FAILED', reasonCode: code, retryable, nextRetryAt };
    }
    if (!await renewReviewProcessingClaim(claim)) return { ...decision, status: 'SKIPPED_DUPLICATE', reasonCode: 'duplicate_processing' };
    const existingAfterClaim = await findDraft();
    if (existingAfterClaim) { await finishReviewProcessingClaim(claim, 'SKIPPED', { lastErrorCode: 'duplicate_draft', draft: existingAfterClaim._id }); return { ...decision, status: 'SKIPPED_DUPLICATE', reasonCode: 'duplicate_processing', draftId: existingAfterClaim._id }; }
    const latestReview = await GoogleReview.findOne({ _id: reviewId, ...scope, googleConnection: review.googleConnection }).lean();
    if (!latestReview || latestReview.reply?.comment || latestReview.reply?.state) {
      await finishReviewProcessingClaim(claim, 'SKIPPED');
      return { ...decision, status: 'SKIPPED_INELIGIBLE', reasonCode: latestReview ? 'already_replied' : 'review_not_found' };
    }
    let created;
    try {
      created = await ReviewReplyDraft.create({ ...scope, generationKey: claim.operationKey, googleConnection: review.googleConnection, rating: review.rating, reviewText: review.reviewText, reviewerName: review.reviewerName, generatedReply: content, status: 'GENERATED', aiModel: ai.model ?? readAiConfig().model, createdBy: userId });
    } catch (error) {
      if (error?.code !== 11000) throw error;
      await finishReviewProcessingClaim(claim, 'SKIPPED', { lastErrorCode: 'duplicate_draft' });
      return { ...decision, status: 'SKIPPED_DUPLICATE', reasonCode: 'duplicate_processing' };
    }
    const processing = await AutomaticReviewReplyProcessing.create({ workspace: workspaceId, accountId: review.accountId, locationId: review.locationId, reviewId: review.reviewId, mode, status: 'GENERATED', reasonCode: 'generated', draft: created._id });
    await finishReviewProcessingClaim(claim, 'GENERATED', { draft: created._id });
    console.info('AI review draft generated', { workspace: String(workspaceId), reviewId: String(review.reviewId), draftId: String(created._id), draftOnly, automaticEligible: decision.automaticEligible, mode });
    if (decision.automaticEligible && !draftOnly) {
      try {
        const job = await enqueuePreparation({ workspace: workspaceId, connectionId: review.googleConnection, accountId: review.accountId, locationId: review.locationId, googleReviewId: review.reviewId, googleReviewDocumentId: review._id, draftId: created._id, policyVersion: 'v1' });
        if (!job) {
          await persistProcessing(processing, 'PREPARATION_FAILED', 'publishing_prepare_queue_unavailable');
        } else {
          await persistProcessing(processing, 'PREPARATION_QUEUED', 'preparation_queued');
        }
        console.info('Automatic review publishing preparation enqueue completed', { workspace: String(workspaceId), reviewId: String(review.reviewId), draftId: String(created._id), queued: Boolean(job), jobId: job?.id });
      } catch (error) {
        await persistProcessing(processing, 'PREPARATION_FAILED', 'publishing_prepare_enqueue_failed');
        console.error('Automatic review publishing preparation enqueue failed', { workspace: String(workspaceId), reviewId: String(review.reviewId), draftId: String(created._id), errorName: error?.name, code: error?.code ?? 'publishing_prepare_enqueue_failed' });
      }
    }
    const automaticQueued = decision.automaticEligible && !draftOnly;
    void Promise.resolve(notify({ workspace: workspaceId, recipient: userId, type: automaticQueued ? 'REVIEW' : 'DRAFT_APPROVAL', title: automaticQueued ? 'AI review reply queued for publishing' : 'AI review draft generated', message: automaticQueued ? 'An eligible AI review reply was queued for automatic publishing.' : 'An AI review reply draft is ready for approval.', relatedResourceType: 'review_reply_draft', relatedResourceId: String(created._id) })).catch(() => {});
    return { ...decision, status: 'GENERATED', draftId: created._id };
  } catch (error) {
    await releaseReviewProcessingClaim(claim, 'RECOVERABLE', { lastErrorCode: 'processing_failed' });
    throw error;
  }
}
