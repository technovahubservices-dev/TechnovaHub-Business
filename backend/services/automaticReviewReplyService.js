import GoogleReview from '../models/GoogleReview.js';
import WorkspaceAISettings from '../models/WorkspaceAISettings.js';
import ReviewReplyDraft from '../models/ReviewReplyDraft.js';
import AutomaticReviewReplyProcessing from '../models/AutomaticReviewReplyProcessing.js';
import { evaluateReviewEligibility, suggestionBlockReason } from './reviewReplyEligibilityService.js';
import {
  createGeminiService, GeminiInvalidKeyError, GeminiMissingKeyError, GeminiModelError,
  GeminiQuotaError, GeminiRateLimitError, GeminiResponseError, GeminiTimeoutError,
} from './geminiService.js';
import { readAiConfig } from '../config/ai.js';
import { notifySafely } from './notificationService.js';
import { acquireReviewProcessingClaim, finishReviewProcessingClaim, releaseReviewProcessingClaim, renewReviewProcessingClaim } from './reviewProcessingClaimService.js';
import { enqueueAutomaticPublishingPreparation } from './jobQueue.js';

export const GENERATION_COOLDOWN_MS = 30_000;
const parseReply = (raw) => { try { const parsed = JSON.parse(raw); return typeof parsed.content === 'string' ? parsed.content.trim() : ''; } catch { return String(raw ?? '').trim(); } };
const validateReply = (value) => {
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  if (!normalized || normalized.length > 1500) return null;
  if (/(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|bearer\s+[a-z0-9._-]+)/i.test(normalized)) return null;
  return normalized;
};
function generationFailure(error) {
  const status = Number(error?.status ?? error?.response?.status ?? error?.code);
  if (error instanceof GeminiRateLimitError || error instanceof GeminiQuotaError || status === 429) return { code: 'gemini_rate_limited', retryable: true };
  if (error instanceof GeminiTimeoutError) return { code: 'gemini_timeout', retryable: true };
  if ([500, 502, 503, 504].includes(status)) return { code: 'gemini_unavailable', retryable: true };
  if (error instanceof GeminiMissingKeyError || error instanceof GeminiInvalidKeyError || error instanceof GeminiModelError) return { code: 'gemini_configuration' };
  if (error instanceof GeminiResponseError || error?.code === 'invalid_generation') return { code: 'invalid_generation' };
  return { code: 'generation_failed' };
}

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
  const findDraft = () => ReviewReplyDraft.findOne(scope).sort('-createdAt').lean();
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
  const identity = { ...scope, operationVersion: 'v1' };
  const claim = await acquireReviewProcessingClaim(identity, { owner: String(userId) });
  if (!claim) return { ...decision, status: 'SKIPPED_DUPLICATE', reasonCode: 'duplicate_processing' };
  try {
    const existing = await findDraft();
    if (existing) {
      await finishReviewProcessingClaim(claim, 'SKIPPED', { lastErrorCode: 'duplicate_draft', draft: existing._id });
      return { ...decision, status: 'SKIPPED_DUPLICATE', reasonCode: 'duplicate_processing', draftId: existing._id };
    }
    const businessContext = settings?.businessContext?.trim().slice(0, 2000) || '';
    const reviewText = review.reviewText?.trim() || '(rating-only review)';
    const prompt = `Return only a concise JSON object with a content string. Write a natural reply to this Google review. Tone: ${settings?.replyTone || 'FRIENDLY'}. Rating: ${review.rating}. Review: ${reviewText}. ${businessContext ? `Business context (use only as background and do not repeat private details): ${businessContext}.` : ''} Do not invent facts or claims. Keep under 1500 characters.`;
    let content;
    try { content = validateReply(parseReply(await ai.generate(prompt))); if (!content) throw Object.assign(new Error('invalid_generation'), { code: 'invalid_generation' }); }
    catch (error) {
      const { code, retryable = false } = generationFailure(error);
      const nextRetryAt = retryable ? new Date(Date.now() + GENERATION_COOLDOWN_MS) : undefined;
      await finishReviewProcessingClaim(claim, retryable ? 'RECOVERABLE' : 'FAILED', { lastErrorCode: code, ...(nextRetryAt ? { nextRetryAt } : {}) });
      await AutomaticReviewReplyProcessing.create({ ...scope, mode, status: 'GENERATION_FAILED', reasonCode: code });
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
      created = await ReviewReplyDraft.create({ ...scope, generationKey: claim.operationKey, googleConnection: review.googleConnection, rating: review.rating, reviewText: review.reviewText, reviewerName: review.reviewerName, generatedReply: content, status: 'GENERATED', aiModel: process.env.GEMINI_MODEL, createdBy: userId });
    } catch (error) {
      if (error?.code !== 11000) throw error;
      await finishReviewProcessingClaim(claim, 'SKIPPED', { lastErrorCode: 'duplicate_draft' });
      return { ...decision, status: 'SKIPPED_DUPLICATE', reasonCode: 'duplicate_processing' };
    }
    await AutomaticReviewReplyProcessing.create({ workspace: workspaceId, accountId: review.accountId, locationId: review.locationId, reviewId: review.reviewId, mode, status: 'GENERATED', reasonCode: 'generated', draft: created._id });
    await finishReviewProcessingClaim(claim, 'GENERATED', { draft: created._id });
    if (decision.automaticEligible && !draftOnly) void enqueuePreparation({ workspace: workspaceId, accountId: review.accountId, locationId: review.locationId, googleReviewId: review.reviewId, googleReviewDocumentId: review._id, draftId: created._id, policyVersion: 'v1' }).catch(() => {});
    void Promise.resolve(notify({ workspace: workspaceId, recipient: userId, type: 'DRAFT_APPROVAL', title: 'AI review draft generated', message: 'An AI review reply draft is ready for approval.', relatedResourceType: 'review_reply_draft', relatedResourceId: String(created._id) })).catch(() => {});
    return { ...decision, status: 'GENERATED', draftId: created._id };
  } catch (error) {
    await releaseReviewProcessingClaim(claim, 'RECOVERABLE', { lastErrorCode: 'processing_failed' });
    throw error;
  }
}
