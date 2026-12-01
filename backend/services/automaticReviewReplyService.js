import GoogleReview from '../models/GoogleReview.js';
import WorkspaceAISettings from '../models/WorkspaceAISettings.js';
import ReviewReplyDraft from '../models/ReviewReplyDraft.js';
import AutomaticReviewReplyProcessing from '../models/AutomaticReviewReplyProcessing.js';
import { evaluateReviewEligibility } from './reviewReplyEligibilityService.js';
import { createGeminiService } from './geminiService.js';
import { readAiConfig } from '../config/ai.js';
import { notifySafely } from './notificationService.js';
import { acquireReviewProcessingClaim, finishReviewProcessingClaim, releaseReviewProcessingClaim } from './reviewProcessingClaimService.js';
import { enqueueAutomaticPublishingPreparation } from './jobQueue.js';

const active = new Set();
const keyFor = (r) => `${r.workspace}:${r.accountId}:${r.locationId}:${r.reviewId}`;
const parseReply = (raw) => { try { const parsed = JSON.parse(raw); return typeof parsed.content === 'string' ? parsed.content.trim() : ''; } catch { return String(raw ?? '').trim(); } };
const validateReply = (value) => {
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  if (!normalized || normalized.length > 1500) return null;
  if (/(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|bearer\s+[a-z0-9._-]+)/i.test(normalized)) return null;
  return normalized;
};
const retryableGenerationError = (error) => ['GeminiTimeoutError', 'GeminiRateLimitError', 'GeminiQuotaError'].includes(error?.name)
  || [429, 500, 502, 503, 504].includes(Number(error?.status ?? error?.response?.status));

export async function processAutomaticReviewReply({ reviewId, workspaceId, userId, mode = 'DRY_RUN', draftOnly = false, ai = createGeminiService(readAiConfig()), notify = notifySafely, enqueuePreparation = enqueueAutomaticPublishingPreparation }) {
  if (mode !== 'DRY_RUN' && mode !== 'DISABLED') return { status: 'SKIPPED_INELIGIBLE', reasonCode: 'unsupported_mode' };
  const review = await GoogleReview.findOne({ _id: reviewId, workspace: workspaceId }).lean();
  if (!review) return { status: 'SKIPPED_INELIGIBLE', reasonCode: 'review_not_found' };
  if (review.workspace && String(review.workspace) !== String(workspaceId)) return { status: 'SKIPPED_INELIGIBLE', reasonCode: 'workspace_mismatch' };
  const settings = await WorkspaceAISettings.findOne({ workspace: workspaceId }).lean();
  if (settings && settings.aiDraftGenerationEnabled === false) {
    await AutomaticReviewReplyProcessing.create({ workspace: workspaceId, accountId: review.accountId, locationId: review.locationId, reviewId: review.reviewId, mode, status: 'SKIPPED_INELIGIBLE', reasonCode: 'ai_generation_disabled' });
    return { eligible: false, draftEligible: false, automaticEligible: false, workspaceId, reviewId: review.reviewId, status: 'SKIPPED_INELIGIBLE', reasonCode: 'ai_generation_disabled' };
  }
  const draft = await ReviewReplyDraft.findOne({ workspace: workspaceId, accountId: review.accountId, locationId: review.locationId, reviewId: review.reviewId }).sort('-createdAt').lean();
  const decision = evaluateReviewEligibility({ workspaceId, review, settings, existingDraft: draft });
  const draftOnlyEligible = decision.reasonCode === 'automation_disabled' && decision.draftEligible;
  if (mode === 'DISABLED' || (!decision.eligible && !draftOnlyEligible)) { await AutomaticReviewReplyProcessing.create({ workspace: workspaceId, accountId: review.accountId, locationId: review.locationId, reviewId: review.reviewId, mode, status: 'SKIPPED_INELIGIBLE', reasonCode: mode === 'DISABLED' ? 'processing_disabled' : decision.reasonCode }); return { ...decision, status: 'SKIPPED_INELIGIBLE' }; }
  if (draft || active.has(keyFor(review))) { return { ...decision, status: 'SKIPPED_DUPLICATE', reasonCode: 'duplicate_processing' }; }
  const identity = { workspace: workspaceId, accountId: review.accountId, locationId: review.locationId, reviewId: review.reviewId, operationVersion: 'v1' };
  const claim = await acquireReviewProcessingClaim(identity, { owner: String(userId) });
  if (!claim) return { ...decision, status: 'SKIPPED_DUPLICATE', reasonCode: 'duplicate_processing' };
  if (claim.attemptCount > 3) {
    await finishReviewProcessingClaim(claim, 'FAILED', { lastErrorCode: 'retry_limit_exceeded' });
    return { ...decision, status: 'GENERATION_FAILED', reasonCode: 'retry_limit_exceeded' };
  }
  active.add(keyFor(review));
  try {
    const businessContext = typeof settings.businessContext === 'string' ? settings.businessContext.trim().slice(0, 2000) : '';
    const prompt = `Return only a concise JSON object with a content string. Write a natural reply to this Google review. Tone: ${settings.replyTone}. Rating: ${review.rating}. Review: ${review.reviewText}. ${businessContext ? `Business context (use only as background and do not repeat private details): ${businessContext}.` : ''} Do not invent facts or claims. Keep under 1500 characters.`;
    let content;
    try { content = validateReply(parseReply(await ai.generate(prompt))); if (!content) throw Object.assign(new Error('invalid_generation'), { code: 'invalid_generation' }); }
    catch (error) { const retryable = retryableGenerationError(error); await AutomaticReviewReplyProcessing.create({ workspace: workspaceId, accountId: review.accountId, locationId: review.locationId, reviewId: review.reviewId, mode, status: 'GENERATION_FAILED', reasonCode: 'generation_failed' }); await finishReviewProcessingClaim(claim, retryable ? 'RECOVERABLE' : 'FAILED', { lastErrorCode: retryable ? 'generation_retryable' : 'generation_failed', ...(retryable ? { nextRetryAt: new Date(Date.now() + 30_000) } : {}) }); return { ...decision, status: 'GENERATION_FAILED', reasonCode: retryable ? 'generation_retryable' : 'generation_failed' }; }
    const existingAfterClaim = await ReviewReplyDraft.findOne({ workspace: workspaceId, accountId: review.accountId, locationId: review.locationId, reviewId: review.reviewId }).sort('-createdAt').lean();
    if (existingAfterClaim) { await finishReviewProcessingClaim(claim, 'SKIPPED', { lastErrorCode: 'duplicate_draft', draft: existingAfterClaim._id }); return { ...decision, status: 'SKIPPED_DUPLICATE', reasonCode: 'duplicate_processing', draftId: existingAfterClaim._id }; }
    const created = await ReviewReplyDraft.create({ workspace: workspaceId, googleConnection: review.googleConnection, accountId: review.accountId, locationId: review.locationId, reviewId: review.reviewId, rating: review.rating, reviewText: review.reviewText, reviewerName: review.reviewerName, generatedReply: content, status: 'GENERATED', aiModel: process.env.GEMINI_MODEL, createdBy: userId });
    await AutomaticReviewReplyProcessing.create({ workspace: workspaceId, accountId: review.accountId, locationId: review.locationId, reviewId: review.reviewId, mode, status: 'GENERATED', reasonCode: 'generated', draft: created._id });
    await finishReviewProcessingClaim(claim, 'GENERATED', { draft: created._id });
    if (decision.automaticEligible && !draftOnly) void enqueuePreparation({ workspace: workspaceId, accountId: review.accountId, locationId: review.locationId, googleReviewId: review.reviewId, googleReviewDocumentId: review._id, draftId: created._id, policyVersion: 'v1' }).catch(() => {});
    void Promise.resolve(notify({ workspace: workspaceId, recipient: userId, type: 'DRAFT_APPROVAL', title: 'AI review draft generated', message: 'An AI review reply draft is ready for approval.', relatedResourceType: 'review_reply_draft', relatedResourceId: String(created._id) })).catch(() => {});
    return { ...decision, status: 'GENERATED', draftId: created._id };
  } catch (error) {
    await releaseReviewProcessingClaim(claim, 'RECOVERABLE', { lastErrorCode: error?.code || 'processing_failed' });
    throw error;
  } finally { active.delete(keyFor(review)); }
}
