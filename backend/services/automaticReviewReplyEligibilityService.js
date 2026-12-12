import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import AutomaticReviewPublishingOperation from '../models/AutomaticReviewPublishingOperation.js';
import { evaluateReviewEligibility } from './reviewReplyEligibilityService.js';
import { automaticPublishingEnabled } from './automaticPublishingConfig.js';
export { automaticPublishingEnabled };
const blocked = (reasonCode, reason) => ({ eligible: false, reasonCode, reason });

export function evaluateAutomaticPublishingEligibility({ workspaceId, workspace, connection, link, review, draft, settings, allowGenerated = false }) {
  if (!workspace || String(workspace._id ?? workspace) !== String(workspaceId)) return blocked('WORKSPACE_INVALID', 'The workspace could not be verified.');
  if (!review || String(review.workspace) !== String(workspaceId)) return blocked('WORKSPACE_MISMATCH', 'The review is not associated with this workspace.');
  if (!draft || String(draft.workspace) !== String(workspaceId)) return blocked('DRAFT_INVALID', 'The reply draft is not associated with this workspace.');
  if (!connection || String(connection.workspace) !== String(workspaceId) || connection.reconnectRequired || connection.disconnectPending || !connection.credentials) return blocked('CONNECTION_INVALID', 'The Google connection is unavailable.');
  if (!link || link.status !== 'linked' || String(link.workspace) !== String(workspaceId) || String(link.googleConnection) !== String(connection._id) || link.accountResource !== `accounts/${review.accountId}` || link.locationResource !== `accounts/${review.accountId}/locations/${review.locationId}`) return blocked('LOCATION_LINK_INVALID', 'The Google location link could not be verified.');
  if (review.reply?.comment || review.reply?.state) return blocked('REVIEW_ALREADY_REPLIED', 'The review already has an owner reply.');
  if (draft.status === 'PUBLISHED') return blocked('DRAFT_ALREADY_PUBLISHED', 'The reply draft has already been published.');
  if (draft.status !== 'APPROVED' && !(allowGenerated && draft.status === 'GENERATED')) return blocked('DRAFT_NOT_APPROVED', 'The reply draft requires explicit approval.');
  const policy = evaluateReviewEligibility({ workspaceId, review, settings, existingDraft: null });
  if (!policy.automaticEligible) return blocked(policy.reasonCode === 'human_review_required' ? 'REVIEW_SENSITIVE' : policy.reasonCode === 'automation_disabled' ? 'AUTOMATION_DISABLED' : policy.reasonCode === 'consent_missing' ? 'CONSENT_MISSING' : 'POLICY_REQUIRES_APPROVAL', policy.reason);
  if (settings.consentVersion !== 'v1') return blocked('CONSENT_MISSING', 'Current automation consent is required.');
  return { eligible: true, reasonCode: 'READY', reason: 'The draft passed the automatic publishing safety checks.' };
}

export function operationKey(identity) { return [identity.workspace, identity.accountId, identity.locationId, identity.reviewId, identity.draft, identity.policyVersion ?? 'v1'].join(':'); }
export async function reserveAutomaticPublishingOperation(identity, { owner = randomUUID(), ttlMs = 300000, incrementAttempt = false } = {}) {
  const key = operationKey(identity); const now = new Date();
  const update = { $set: { ...identity, operationKey: key, owner, reservationToken: randomUUID(), reservationExpiresAt: new Date(now.getTime() + ttlMs), status: 'RESERVED' } };
  if (incrementAttempt) update.$inc = { attemptCount: 1 };
  const statuses = incrementAttempt ? ['ELIGIBILITY_CHECK', 'READY', 'BLOCKED', 'DISABLED', 'FAILED'] : ['ELIGIBILITY_CHECK', 'READY'];
  const expiredPreparation = { status: 'RESERVED', reservationExpiresAt: { $lte: now }, lastAttemptAt: { $exists: false }, attemptCount: 0 };
  try { return await AutomaticReviewPublishingOperation.findOneAndUpdate({ operationKey: key, $or: [{ status: { $in: statuses } }, expiredPreparation] }, update, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true, runValidators: true }).lean(); }
  catch (error) { if (error?.code === 11000) return null; throw error; }
}
export async function recordPublishingDisabled(identity) {
  if (mongoose.connection.readyState !== 1) return { status: 'DISABLED', reasonCode: 'publishing_disabled' };
  return AutomaticReviewPublishingOperation.findOneAndUpdate({ operationKey: operationKey(identity) }, { $set: { ...identity, status: 'DISABLED', errorCode: 'publishing_disabled' } }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }).lean();
}
