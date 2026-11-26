import GoogleReview from '../models/GoogleReview.js';
import WorkspaceAISettings from '../models/WorkspaceAISettings.js';
import ReviewReplyDraft from '../models/ReviewReplyDraft.js';
import AutomaticReviewReplyProcessing from '../models/AutomaticReviewReplyProcessing.js';
import { evaluateReviewEligibility } from './reviewReplyEligibilityService.js';
import { createGeminiService } from './geminiService.js';
import { readAiConfig } from '../config/ai.js';
import { notifySafely } from './notificationService.js';

const active = new Set();
const keyFor = (r) => `${r.workspace}:${r.accountId}:${r.locationId}:${r.reviewId}`;
const parseReply = (raw) => { try { const parsed = JSON.parse(raw); return typeof parsed.content === 'string' ? parsed.content.trim() : ''; } catch { return String(raw ?? '').trim(); } };

export async function processAutomaticReviewReply({ reviewId, workspaceId, userId, mode = 'DRY_RUN', ai = createGeminiService(readAiConfig()), notify = notifySafely }) {
  if (mode !== 'DRY_RUN' && mode !== 'DISABLED') return { status: 'SKIPPED_INELIGIBLE', reasonCode: 'unsupported_mode' };
  const review = await GoogleReview.findOne({ _id: reviewId, workspace: workspaceId }).lean();
  if (!review) return { status: 'SKIPPED_INELIGIBLE', reasonCode: 'review_not_found' };
  const settings = await WorkspaceAISettings.findOne({ workspace: workspaceId }).lean();
  const draft = await ReviewReplyDraft.findOne({ workspace: workspaceId, accountId: review.accountId, locationId: review.locationId, reviewId: review.reviewId }).sort('-createdAt').lean();
  const decision = evaluateReviewEligibility({ workspaceId, review, settings, existingDraft: draft });
  if (mode === 'DISABLED' || !decision.eligible) { await AutomaticReviewReplyProcessing.create({ workspace: workspaceId, accountId: review.accountId, locationId: review.locationId, reviewId: review.reviewId, mode, status: 'SKIPPED_INELIGIBLE', reasonCode: mode === 'DISABLED' ? 'processing_disabled' : decision.reasonCode }); return { ...decision, status: 'SKIPPED_INELIGIBLE' }; }
  if (draft || active.has(keyFor(review))) { return { ...decision, status: 'SKIPPED_DUPLICATE', reasonCode: 'duplicate_processing' }; }
  active.add(keyFor(review));
  try {
    const prompt = `Return only a concise JSON object with a content string. Write a natural reply to this Google review. Tone: ${settings.replyTone}. Rating: ${review.rating}. Review: ${review.reviewText}. Do not invent facts. Keep under 1500 characters.`;
    let content;
    try { content = parseReply(await ai.generate(prompt)); if (!content || content.length > 1500) throw new Error('invalid_generation'); }
    catch { await AutomaticReviewReplyProcessing.create({ workspace: workspaceId, accountId: review.accountId, locationId: review.locationId, reviewId: review.reviewId, mode, status: 'GENERATION_FAILED', reasonCode: 'generation_failed' }); return { ...decision, status: 'GENERATION_FAILED', reasonCode: 'generation_failed' }; }
    const created = await ReviewReplyDraft.create({ workspace: workspaceId, googleConnection: review.googleConnection, accountId: review.accountId, locationId: review.locationId, reviewId: review.reviewId, rating: review.rating, reviewText: review.reviewText, reviewerName: review.reviewerName, generatedReply: content, status: 'GENERATED', aiModel: process.env.GEMINI_MODEL, createdBy: userId });
    await AutomaticReviewReplyProcessing.create({ workspace: workspaceId, accountId: review.accountId, locationId: review.locationId, reviewId: review.reviewId, mode, status: 'GENERATED', reasonCode: 'generated', draft: created._id });
    void notify({ workspace: workspaceId, recipient: userId, type: 'DRAFT_APPROVAL', title: 'AI review draft generated', message: 'An AI review reply draft is ready for approval.', relatedResourceType: 'review_reply_draft', relatedResourceId: String(created._id) });
    return { ...decision, status: 'GENERATED', draftId: created._id };
  } finally { active.delete(keyFor(review)); }
}
