import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import Business from '../models/Business.js';
import GoogleReview from '../models/GoogleReview.js';
import GoogleConnection from '../models/GoogleConnection.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import ReviewReplyDraft from '../models/ReviewReplyDraft.js';
import WorkspaceAISettings from '../models/WorkspaceAISettings.js';
import AutomaticReviewPublishingOperation from '../models/AutomaticReviewPublishingOperation.js';
import { googleReviewsClient } from './googleReviewsClient.js';
import { evaluateAutomaticPublishingEligibility, reserveAutomaticPublishingOperation } from './automaticReviewReplyEligibilityService.js';
import { automaticPublishingEnabled, singleReviewTestAllows } from './automaticPublishingConfig.js';
import { notifySafely } from './notificationService.js';
import { recordAudit } from './auditService.js';

export class AutomaticReviewPublishingError extends Error {
  constructor(code, message, status = 409) { super(message); this.name = 'AutomaticReviewPublishingError'; this.code = code; this.status = status; }
}

const safeProviderCode = (error) => {
  const status = Number(error?.response?.status ?? error?.status);
  if (status === 401 || status === 403) return 'reauthorization_required';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'provider_unavailable';
  if (error?.code === 'ECONNABORTED' || error?.code === 'ETIMEDOUT') return 'provider_timeout';
  return 'provider_failed';
};

const operationUpdate = async (operation, filter, update) => AutomaticReviewPublishingOperation.updateOne({ _id: operation._id, owner: operation.owner, reservationToken: operation.reservationToken, status: 'RESERVED', ...filter }, update);

export async function publishAutomaticReviewReply({ operationId, workspaceId, userId, connectionService, reviews = googleReviewsClient, now = new Date() }) {
  if (!automaticPublishingEnabled()) return { status: 'DISABLED', reasonCode: 'publishing_disabled' };
  if (!mongoose.isObjectIdOrHexString(workspaceId) || !mongoose.isObjectIdOrHexString(operationId)) throw new AutomaticReviewPublishingError('invalid_operation', 'The publishing operation is invalid.', 400);

  const operation = await AutomaticReviewPublishingOperation.findOne({ _id: operationId, workspace: workspaceId }).lean();
  if (!operation) throw new AutomaticReviewPublishingError('operation_not_found', 'The publishing operation was not found.', 404);
  if (!singleReviewTestAllows(operation.reviewId, process.env, now.getTime()) || (process.env.AUTOMATIC_REVIEW_PUBLISH_SINGLE_WORKSPACE_ID && String(operation.workspace) !== String(process.env.AUTOMATIC_REVIEW_PUBLISH_SINGLE_WORKSPACE_ID))) return { status: 'BLOCKED', reasonCode: 'single_review_test_fence' };
  if (['PUBLISHED', 'UNCERTAIN'].includes(operation.status)) return { status: operation.status, operationId: operation._id };
  if (Number(operation.attemptCount ?? 0) >= 3) return { status: 'FAILED', reasonCode: 'retry_exhausted', operationId: operation._id };
  const owner = `automatic-worker:${randomUUID()}`;
  const reserved = await reserveAutomaticPublishingOperation({ workspace: workspaceId, googleConnection: operation.googleConnection, accountId: operation.accountId, locationId: operation.locationId, reviewId: operation.reviewId, draft: operation.draft, policyVersion: operation.policyVersion ?? 'v1' }, { owner });
  if (!reserved) return { status: 'DUPLICATE', reasonCode: 'operation_reserved' };

  const [workspace, review, draft, settings, connection] = await Promise.all([
    Business.findById(workspaceId).select('_id owner').lean(),
    GoogleReview.findOne({ _id: operation.reviewId, workspace: workspaceId }).lean(),
    ReviewReplyDraft.findOne({ _id: operation.draft, workspace: workspaceId }).lean(),
    WorkspaceAISettings.findOne({ workspace: workspaceId }).lean(),
    GoogleConnection.findOne({ _id: operation.googleConnection, workspace: workspaceId }).select('_id workspace credentials reconnectRequired disconnectPending user').lean(),
  ]);
  const link = review ? await GoogleLocationLink.findOne({ workspace: workspaceId, googleConnection: operation.googleConnection, accountResource: `accounts/${review.accountId}`, locationResource: `accounts/${review.accountId}/locations/${review.locationId}`, status: 'linked' }).select('_id').lean() : null;
  const decision = evaluateAutomaticPublishingEligibility({ workspaceId, workspace, connection, link, review, draft, settings, allowGenerated: true });
  if (!decision.eligible) {
    await operationUpdate(reserved, {}, { $set: { status: 'BLOCKED', errorCode: decision.reasonCode }, $unset: { reservationToken: 1, reservationExpiresAt: 1 } });
    return { status: 'BLOCKED', reasonCode: decision.reasonCode };
  }
  if (!connectionService?.withAccessToken) throw new AutomaticReviewPublishingError('connection_unavailable', 'The Google connection is unavailable.', 409);
  const parent = `accounts/${review.accountId}/locations/${review.locationId}`;
  const replyText = draft.editedReply || draft.generatedReply;
  try {
    const result = await connectionService.withAccessToken(connection.user, async (token) => {
      const current = await reviews.get(token, parent, review.reviewId);
      if (current?.name !== `${parent}/reviews/${review.reviewId}`) throw new AutomaticReviewPublishingError('review_mismatch', 'The review does not belong to the linked location.', 409);
      if (current.reviewReply?.comment) throw new AutomaticReviewPublishingError('review_already_replied', 'The review already has a reply.', 409);
      return reviews.updateReply(token, parent, review.reviewId, replyText);
    }, { workspace: workspaceId, connectionId: String(connection._id) });
    if (result?.connectionStatus) throw new AutomaticReviewPublishingError(result.connectionStatus, 'The Google connection requires attention.', 409);
    if (result?.providerError) throw result.providerError;
    await ReviewReplyDraft.updateOne({ _id: draft._id, workspace: workspaceId, status: { $in: ['GENERATED', 'APPROVED'] } }, { $set: { status: 'PUBLISHED', publishedAt: now, providerResult: 'confirmed' }, $unset: { failureCode: 1 } });
    await operationUpdate(reserved, {}, { $set: { status: 'PUBLISHED', completedAt: now, errorCode: null }, $unset: { reservationToken: 1, reservationExpiresAt: 1 } });
    void recordAudit({ workspace: workspaceId, actor: userId ?? workspace.owner, action: 'review.automatic_reply_published', resourceType: 'review_reply_draft', resourceId: String(draft._id), metadata: { operationId: String(operation._id) } }).catch(() => {});
    void notifySafely({ workspace: workspaceId, recipient: userId ?? workspace.owner, type: 'REVIEW', title: 'AI review reply published', message: 'An eligible review reply was published automatically.', relatedResourceType: 'review_reply_draft', relatedResourceId: String(draft._id) }).catch(() => {});
    return { status: 'PUBLISHED', operationId: operation._id, draftId: draft._id };
  } catch (error) {
    const code = error instanceof AutomaticReviewPublishingError ? error.code : safeProviderCode(error);
    const uncertain = code === 'provider_timeout' || code === 'provider_unavailable';
    await operationUpdate(reserved, {}, { $set: { status: uncertain ? 'UNCERTAIN' : 'FAILED', errorCode: code, completedAt: now }, $unset: { reservationToken: 1, reservationExpiresAt: 1 } });
    await ReviewReplyDraft.updateOne({ _id: draft._id, workspace: workspaceId, status: { $in: ['GENERATED', 'APPROVED'] } }, { $set: { status: 'FAILED', failureCode: code } });
    if (error instanceof AutomaticReviewPublishingError) throw error;
    throw new AutomaticReviewPublishingError(code, 'Google did not confirm the automatic reply.', 502);
  }
}
