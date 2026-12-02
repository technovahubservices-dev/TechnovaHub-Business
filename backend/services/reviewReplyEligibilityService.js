const sensitive = /\b(lawsuit|sue|lawyer|attorney|court|police|fraud|scam|threat|assault|injur|racist|discriminat|ssn|social security|credit card|password)\b/i;

export function suggestionBlockReason(review, settings) {
  if (settings?.aiDraftGenerationEnabled === false) return 'ai_generation_disabled';
  if (review.reply?.comment || review.reply?.state) return 'already_replied';
  if (!review.reviewId || !Number.isInteger(review.rating) || review.rating < 1 || review.rating > 5) return 'invalid_review';
  return null;
}

export function evaluateReviewEligibility({ workspaceId, review, settings, existingDraft }) {
  const base = { eligible: false, draftEligible: false, automaticEligible: false, approvalRequired: false, workspaceId, reviewId: review?.reviewId ?? null };
  if (!settings) return { ...base, reasonCode: 'settings_missing', reason: 'AI review settings are not configured.' };
  if (!review?.reviewId || !Number.isInteger(review.rating) || review.rating < 1 || review.rating > 5) return { ...base, reasonCode: 'invalid_review', reason: 'The review record is incomplete.' };
  if (review.reply?.comment || ['PUBLISHED', 'PUBLISHING'].includes(existingDraft?.status)) return { ...base, reasonCode: 'already_replied', reason: 'This review already has a reply or is being published.' };
  if (existingDraft && ['PUBLISHED', 'PUBLISHING', 'APPROVED', 'GENERATED', 'PENDING'].includes(existingDraft.status)) return { ...base, reasonCode: 'already_processed', reason: 'This review is already being processed.' };
  const text = typeof review.reviewText === 'string' ? review.reviewText.trim() : '';
  if (!text) return { ...base, reasonCode: 'empty_review', reason: 'Rating-only reviews require human review.' };
  if (sensitive.test(text)) return { ...base, draftEligible: true, approvalRequired: true, reasonCode: 'human_review_required', reason: 'This review requires human review.' };

  const draftEligible = true;
  const automaticMode = settings.automaticRepliesEnabled && settings.reviewReplyMode === 'AUTOMATIC';
  if (!automaticMode) return { ...base, draftEligible, reasonCode: 'automation_disabled', reason: 'This workspace is configured for suggestions only.' };
  const consentGranted = settings.consentStatus === 'GRANTED' && settings.consentAcceptedBy && settings.consentAcceptedAt && settings.consentVersion;
  if (!consentGranted) return { ...base, draftEligible, reasonCode: 'consent_missing', reason: 'Explicit automation consent is required.' };
  if (!settings.eligibleRatings?.includes(review.rating)) return { ...base, draftEligible, approvalRequired: true, reasonCode: 'rating_not_eligible', reason: 'This rating requires owner approval under the configured rules.' };
  if (settings.excludedReviewConditions?.some((condition) => condition === 'negative' && review.rating <= 3)) return { ...base, draftEligible, approvalRequired: true, reasonCode: 'approval_required_rating', reason: 'Reviews below four stars require owner approval.' };
  return { ...base, eligible: true, draftEligible, automaticEligible: true, reasonCode: 'eligible', reason: 'The review meets the configured automation rules.' };
}
