import mongoose from 'mongoose';
import AutomaticReviewPublishingOperation from '../models/AutomaticReviewPublishingOperation.js';
import GoogleReview from '../models/GoogleReview.js';
import ReviewReplyDraft from '../models/ReviewReplyDraft.js';
import WorkspaceAISettings from '../models/WorkspaceAISettings.js';
import GoogleConnection from '../models/GoogleConnection.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import Business from '../models/Business.js';
import { evaluateAutomaticPublishingEligibility, reserveAutomaticPublishingOperation, operationKey } from './automaticReviewReplyEligibilityService.js';
import { recordAudit } from './auditService.js';
import { shadowModeEnabled } from './automaticPublishingConfig.js';
export { shadowModeEnabled };

export async function runAutomaticReviewPublishingShadow({ operationId, workspaceId, identity }) {
  if (!shadowModeEnabled()) return { outcome: 'SHADOW_DISABLED', reasonCode: 'shadow_mode_disabled' };
  if (mongoose.connection.readyState !== 1) return { outcome: 'SHADOW_FAILED', reasonCode: 'database_unavailable' };
  const operation = operationId ? await AutomaticReviewPublishingOperation.findOne({ _id: operationId, workspace: workspaceId }).lean() : null;
  const source = operation ?? identity;
  if (!source?.workspace || String(source.workspace) !== String(workspaceId)) return { outcome: 'SHADOW_BLOCKED', reasonCode: 'workspace_mismatch' };
  const [workspace, review, draft, settings] = await Promise.all([
    Business.findById(workspaceId).select('_id').lean(),
    GoogleReview.findOne({ reviewId: source.reviewId, workspace: workspaceId, googleConnection: source.googleConnection, accountId: source.accountId, locationId: source.locationId }).lean(),
    ReviewReplyDraft.findOne({ _id: source.draft, workspace: workspaceId, googleConnection: source.googleConnection }).lean(),
    WorkspaceAISettings.findOne({ workspace: workspaceId }).lean(),
  ]);
  const connection = review ? await GoogleConnection.findOne({ _id: review.googleConnection, workspace: workspaceId }).select('_id workspace credentials reconnectRequired disconnectPending').lean() : null;
  const link = review ? await GoogleLocationLink.findOne({ workspace: workspaceId, googleConnection: review.googleConnection, accountResource: `accounts/${review.accountId}`, locationResource: `accounts/${review.accountId}/locations/${review.locationId}`, status: 'linked' }).lean() : null;
  const decision = evaluateAutomaticPublishingEligibility({ workspaceId, workspace, connection, link, review, draft, settings });
  if (!decision.eligible) return persistOutcome(source, workspaceId, 'SHADOW_BLOCKED', decision.reasonCode);
  const reserved = await reserveAutomaticPublishingOperation({ workspace: workspaceId, googleConnection: review.googleConnection, accountId: review.accountId, locationId: review.locationId, reviewId: review.reviewId, draft: draft._id, policyVersion: 'v1' }, { owner: 'shadow-worker' });
  if (!reserved) return persistOutcome(source, workspaceId, 'SHADOW_DUPLICATE', 'duplicate_operation');
  return persistOutcome(reserved, workspaceId, 'SHADOW_WOULD_PUBLISH', 'eligible_no_write');
}

async function persistOutcome(source, workspaceId, outcome, reasonCode) {
  const key = source.operationKey ?? operationKey(source);
  if (mongoose.connection.readyState === 1) {
    await AutomaticReviewPublishingOperation.findOneAndUpdate({ operationKey: key, workspace: workspaceId }, { $set: { status: outcome === 'SHADOW_WOULD_PUBLISH' ? 'READY' : outcome === 'SHADOW_DISABLED' ? 'DISABLED' : 'BLOCKED', shadowMode: true, shadowOutcome: outcome, errorCode: reasonCode } }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true });
    if (source.owner) void recordAudit({ workspace: workspaceId, actor: source.owner, action: `review.automation_shadow_${outcome.toLowerCase().replaceAll('_', '.')}`, resourceType: 'automatic_review_publishing_operation', resourceId: String(source._id ?? key), metadata: { reasonCode } }).catch(() => {});
  }
  return { outcome, reasonCode };
}
