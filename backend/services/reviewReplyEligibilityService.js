const sensitive = /\b(lawsuit|sue|lawyer|attorney|court|police|fraud|scam|threat|assault|injur|racist|discriminat|ssn|social security|credit card|password)\b/i;

export function evaluateReviewEligibility({ workspaceId, review, settings, existingDraft }) {
  const base = { eligible: false, workspaceId, reviewId: review?.reviewId ?? null };
  if (!settings) return { ...base, reasonCode: 'settings_missing', reason: 'AI review settings are not configured.' };
  if (!settings.automaticRepliesEnabled || settings.reviewReplyMode !== 'AUTOMATIC') return { ...base, reasonCode: 'automation_disabled', reason: 'This workspace is configured for suggestions only.' };
  if (settings.consentStatus !== 'GRANTED' || !settings.consentAcceptedBy || !settings.consentAcceptedAt || !settings.consentVersion) return { ...base, reasonCode: 'consent_missing', reason: 'Explicit automation consent is required.' };
  if (!review?.reviewId || !Number.isInteger(review.rating) || review.rating < 1 || review.rating > 5) return { ...base, reasonCode: 'invalid_review', reason: 'The review record is incomplete.' };
  if (!settings.eligibleRatings?.includes(review.rating)) return { ...base, reasonCode: 'rating_not_eligible', reason: 'This rating is outside the configured eligibility rules.' };
  if (review.reply?.comment || ['PUBLISHED', 'PUBLISHING'].includes(existingDraft?.status)) return { ...base, reasonCode: 'already_replied', reason: 'This review already has a reply or is being published.' };
  if (existingDraft && ['PUBLISHED', 'PUBLISHING', 'APPROVED', 'GENERATED', 'PENDING'].includes(existingDraft.status)) return { ...base, reasonCode: 'already_processed', reason: 'This review is already being processed.' };
  const text = typeof review.reviewText === 'string' ? review.reviewText.trim() : '';
  if (!text) return { ...base, reasonCode: 'empty_review', reason: 'Rating-only reviews require human review.' };
  if (sensitive.test(text)) return { ...base, reasonCode: 'human_review_required', reason: 'This review requires human review.' };
  if (settings.excludedReviewConditions?.some((condition) => condition === 'negative' && review.rating <= 3)) return { ...base, reasonCode: 'excluded_condition', reason: 'This review matches an excluded condition.' };
  return { ...base, eligible: true, reasonCode: 'eligible', reason: 'The review meets the configured automation rules.' };
}
