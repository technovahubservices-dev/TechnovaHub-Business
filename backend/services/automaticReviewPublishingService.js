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
import { evaluateAutomaticPublishingEligibility, reserveAutomaticPublishingOperation, operationKey } from './automaticReviewReplyEligibilityService.js';
import { automaticPublishingEnabled, singleReviewTestAllows } from './automaticPublishingConfig.js';
import { notifySafely } from './notificationService.js';
import { recordAudit } from './auditService.js';

export class AutomaticReviewPublishingError extends Error {
  constructor(code, message, status = 409) { super(message); this.name = 'AutomaticReviewPublishingError'; this.code = code; this.status = status; }
}

const safeProviderCode = (error) => {
  const status = providerDiagnostics(error).status;
  if (status === 401 || status === 403) return 'reauthorization_required';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'provider_unavailable';
  if (error?.code === 'ECONNABORTED' || error?.code === 'ETIMEDOUT') return 'provider_timeout';
  return 'provider_failed';
};

const sanitizeMessage = (value) => String(value ?? '')
  .replace(/https?:\/\/[^\s]+/gi, '[endpoint]')
  .replace(/bearer\s+[^\s]+/gi, 'Bearer [redacted]')
  .replace(/(token|secret|password|credential)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
  .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '[email]')
  .replace(/accounts\/[^\s/]+(?:\/locations\/[^\s/]+)?/gi, '[resource]')
  .slice(0, 240);

function providerDiagnostics(error) {
  let current = error;
  const seen = new Set();
  for (let depth = 0; current && depth < 5 && !seen.has(current); depth += 1) {
    seen.add(current);
    if (current.response) {
      const body = current.response.data?.error ?? current.response.data?.errors?.[0] ?? current.response.data;
      return {
        status: Number(current.response.status ?? current.status) || undefined,
        code: body?.status ?? body?.reason ?? body?.code ?? current.code,
        message: sanitizeMessage(body?.message ?? current.message),
      };
    }
    current = current.cause;
  }
  return { status: Number(error?.status) || undefined, code: error?.code, message: sanitizeMessage(error?.message) };
}

async function markOperation(operation, workspaceId, status, errorCode, extra = {}) {
  if (!operation?._id) return;
  await AutomaticReviewPublishingOperation.updateOne(
    { _id: operation._id, workspace: workspaceId, status: { $in: ['ELIGIBILITY_CHECK', 'READY', 'FAILED', 'BLOCKED', 'DISABLED'] } },
    { $set: { status, errorCode, completedAt: new Date(), ...extra }, $unset: { reservationToken: 1, reservationExpiresAt: 1 } },
  );
}
// A reply write is not safely repeatable after authorization, validation or
// provider errors. Only an explicit rate-limit response is retried; timeouts
// and 5xx responses remain UNCERTAIN and must be reconciled first.
export const confirmedSafeToRetry = (code, status) => Number(status) === 429 && code === 'rate_limited';
export const MAX_PUBLICATION_ATTEMPTS = 3;

function unwrapProviderResult(result) {
  if (result?.providerError) throw result.providerError;
  return result?.data ?? result;
}

function assertReplyConfirmed(result, expectedText) {
  const payload = unwrapProviderResult(result);
  const confirmedText = payload?.reviewReply?.comment ?? payload?.comment;
  if (typeof confirmedText !== 'string' || confirmedText !== expectedText) {
    throw new AutomaticReviewPublishingError('reply_not_confirmed', 'Google did not confirm the submitted reply.', 502);
  }
  return payload;
}

const operationUpdate = async (operation, filter, update) => AutomaticReviewPublishingOperation.updateOne({ _id: operation._id, owner: operation.owner, reservationToken: operation.reservationToken, status: 'RESERVED', ...filter }, update);

export async function publishAutomaticReviewReply({ operationId, workspaceId, userId, connectionService, reviews = googleReviewsClient, now = new Date() }) {
  if (!mongoose.isObjectIdOrHexString(workspaceId) || !mongoose.isObjectIdOrHexString(operationId)) throw new AutomaticReviewPublishingError('invalid_operation', 'The publishing operation is invalid.', 400);

  const operation = await AutomaticReviewPublishingOperation.findOne({ _id: operationId, workspace: workspaceId }).lean();
  if (!operation) throw new AutomaticReviewPublishingError('operation_not_found', 'The publishing operation was not found.', 404);
  if (['PUBLISHED', 'UNCERTAIN'].includes(operation.status)) return { status: operation.status, operationId: operation._id };
  if (operation.status === 'RESERVED' && Number(operation.attemptCount) > 0) {
    return { status: 'DUPLICATE', reasonCode: 'operation_reserved', operationId: operation._id };
  }
  if (!automaticPublishingEnabled()) {
    await markOperation(operation, workspaceId, 'DISABLED', 'publishing_disabled');
    console.info('Automatic review publishing disabled by server gate', { workspace: String(workspaceId), operationId: String(operationId), reasonCode: 'publishing_disabled' });
    return { status: 'DISABLED', reasonCode: 'publishing_disabled', operationId: operation._id };
  }
  if (!singleReviewTestAllows(operation.reviewId, process.env, now.getTime()) || (process.env.AUTOMATIC_REVIEW_PUBLISH_SINGLE_WORKSPACE_ID && String(operation.workspace) !== String(process.env.AUTOMATIC_REVIEW_PUBLISH_SINGLE_WORKSPACE_ID))) {
    await markOperation(operation, workspaceId, 'BLOCKED', 'single_review_test_fence');
    console.info('Automatic review publishing blocked by test fence', { workspace: String(workspaceId), operationId: String(operationId), reviewId: String(operation.reviewId), reasonCode: 'single_review_test_fence' });
    return { status: 'BLOCKED', reasonCode: 'single_review_test_fence', operationId: operation._id };
  }
  if (Number(operation.attemptCount ?? 0) >= MAX_PUBLICATION_ATTEMPTS) {
    await markOperation(operation, workspaceId, 'FAILED', 'retry_exhausted');
    await ReviewReplyDraft.updateOne({ _id: operation.draft, workspace: workspaceId, status: { $in: ['GENERATED', 'APPROVED'] } }, { $set: { status: 'FAILED', failureCode: 'retry_exhausted' } });
    const lastAttempt = Array.isArray(operation.attemptHistory) ? operation.attemptHistory.at(-1) : undefined;
    console.warn('Automatic review publishing retry budget exhausted before provider call', {
      operationId: String(operation._id),
      workspace: String(workspaceId),
      operationStatus: operation.status,
      attemptCount: Number(operation.attemptCount ?? 0),
      maxAttempts: MAX_PUBLICATION_ATTEMPTS,
      priorAttempts: Array.isArray(operation.attemptHistory) ? operation.attemptHistory.length : 0,
      lastProviderStatus: operation.providerStatus ?? lastAttempt?.providerStatus,
      lastProviderCode: operation.providerCode ?? lastAttempt?.code,
      lastRetryDecision: lastAttempt?.retryDecision,
      providerCallMade: false,
    });
    return { status: 'FAILED', reasonCode: 'retry_exhausted', operationId: operation._id, providerCallMade: false, priorAttempts: Array.isArray(operation.attemptHistory) ? operation.attemptHistory.length : 0 };
  }
  const reviewLookup = mongoose.isObjectIdOrHexString(operation.reviewId)
    ? { workspace: workspaceId, googleConnection: operation.googleConnection, accountId: operation.accountId, locationId: operation.locationId, $or: [{ reviewId: operation.reviewId }, { _id: operation.reviewId }] }
    : { reviewId: operation.reviewId, workspace: workspaceId, googleConnection: operation.googleConnection, accountId: operation.accountId, locationId: operation.locationId };
  const [workspace, review, draft, settings, connection] = await Promise.all([
    Business.findById(workspaceId).select('_id owner').lean(),
    GoogleReview.findOne(reviewLookup).lean(),
    ReviewReplyDraft.findOne({ _id: operation.draft, workspace: workspaceId, googleConnection: operation.googleConnection, reviewId: operation.reviewId, accountId: operation.accountId, locationId: operation.locationId }).lean(),
    WorkspaceAISettings.findOne({ workspace: workspaceId }).lean(),
    GoogleConnection.findOne({ _id: operation.googleConnection, workspace: workspaceId }).select('_id workspace credentials reconnectRequired disconnectPending user').lean(),
  ]);
  const reviewId = review?.reviewId ?? operation.reviewId;
  let resolvedDraft = draft;
  if (review && String(review.reviewId) !== String(operation.reviewId)) {
    resolvedDraft = await ReviewReplyDraft.findOne({ _id: operation.draft, workspace: workspaceId, googleConnection: operation.googleConnection, reviewId, accountId: operation.accountId, locationId: operation.locationId }).lean();
  }
  const link = review ? await GoogleLocationLink.findOne({ workspace: workspaceId, googleConnection: operation.googleConnection, accountResource: `accounts/${review.accountId}`, locationResource: `accounts/${review.accountId}/locations/${review.locationId}`, status: 'linked' }).lean() : null;
  const decision = evaluateAutomaticPublishingEligibility({ workspaceId, workspace, connection, link, review, draft: resolvedDraft, settings, allowGenerated: true });
  if (!decision.eligible) {
    await markOperation(operation, workspaceId, 'BLOCKED', decision.reasonCode);
    console.info('Automatic review publishing blocked by eligibility', { workspace: String(workspaceId), operationId: String(operationId), reviewId: String(reviewId), reasonCode: decision.reasonCode });
    return { status: 'BLOCKED', reasonCode: decision.reasonCode, operationId: operation._id };
  }
  const owner = `automatic-worker:${randomUUID()}`;
  if (String(operation.reviewId) !== String(reviewId)) {
    try {
      await AutomaticReviewPublishingOperation.updateOne({ _id: operation._id, workspace: workspaceId }, { $set: { reviewId, operationKey: operationKey({ workspace: workspaceId, accountId: operation.accountId, locationId: operation.locationId, reviewId, draft: operation.draft, policyVersion: operation.policyVersion ?? 'v1' }) } });
      operation.reviewId = reviewId;
    } catch (error) {
      if (error?.code !== 11000) throw error;
    }
  }
  const reserved = await reserveAutomaticPublishingOperation({ workspace: workspaceId, googleConnection: operation.googleConnection, accountId: operation.accountId, locationId: operation.locationId, reviewId, draft: operation.draft, policyVersion: operation.policyVersion ?? 'v1', consentVersion: settings.consentVersion, initiatedBy: userId ?? 'automatic-worker', lastAttemptAt: now }, { owner, incrementAttempt: true });
  if (!reserved) return { status: 'DUPLICATE', reasonCode: 'operation_reserved' };
  const parent = `accounts/${review.accountId}/locations/${review.locationId}`;
  try {
    if (!connectionService?.withAccessToken) throw new AutomaticReviewPublishingError('connection_unavailable', 'The Google connection is unavailable.', 409);
    const replyText = resolvedDraft.editedReply || resolvedDraft.generatedReply;
    const providerResult = await connectionService.withAccessToken(connection.user, async (token) => {
      const current = await reviews.get(token, parent, reviewId);
      if (current?.name !== `${parent}/reviews/${reviewId}`) throw new AutomaticReviewPublishingError('review_mismatch', 'The review does not belong to the linked location.', 409);
      if (current.reviewReply?.comment || current.reviewReply?.reviewReplyState) {
        throw new AutomaticReviewPublishingError('review_already_replied', 'The review already has a reply.', 409);
      }
      const currentSettings = await WorkspaceAISettings.findOne({ workspace: workspaceId }).lean();
      const currentDecision = evaluateAutomaticPublishingEligibility({ workspaceId, workspace, connection, link, review, draft: resolvedDraft, settings: currentSettings, allowGenerated: true });
      if (!currentDecision.eligible || currentSettings.consentVersion !== settings.consentVersion) {
        throw new AutomaticReviewPublishingError('publishing_settings_changed', 'Automatic publishing settings changed before the reply could be sent.', 409);
      }
      return reviews.updateReply(token, parent, reviewId, replyText);
    }, { workspace: workspaceId, connectionId: String(connection._id) });
    if (providerResult?.connectionStatus) throw new AutomaticReviewPublishingError(providerResult.connectionStatus, 'The Google connection requires attention.', 409);
    assertReplyConfirmed(providerResult, replyText);
    await ReviewReplyDraft.updateOne({ _id: resolvedDraft._id, workspace: workspaceId, status: { $in: ['GENERATED', 'APPROVED'] } }, { $set: { status: 'PUBLISHED', publishedAt: now, providerResult: 'confirmed' }, $unset: { failureCode: 1 } });
    await operationUpdate(reserved, {}, { $set: { status: 'PUBLISHED', completedAt: now, errorCode: null, providerStatus: 200 }, $push: { attemptHistory: { attempt: reserved.attemptCount, at: now, status: 'PUBLISHED', providerStatus: 200, retryDecision: 'stop' } }, $unset: { reservationToken: 1, reservationExpiresAt: 1 } });
    void recordAudit({ workspace: workspaceId, actor: userId ?? workspace.owner, action: 'review.automatic_reply_published', resourceType: 'review_reply_draft', resourceId: String(resolvedDraft._id), metadata: { operationId: String(operation._id) } }).catch(() => {});
    void notifySafely({ workspace: workspaceId, recipient: userId ?? workspace.owner, type: 'REVIEW', title: 'AI review reply published', message: 'An eligible review reply was published automatically.', relatedResourceType: 'review_reply_draft', relatedResourceId: String(resolvedDraft._id) }).catch(() => {});
    return { status: 'PUBLISHED', operationId: operation._id, draftId: resolvedDraft._id };
  } catch (error) {
    const diagnostics = providerDiagnostics(error);
    const code = error instanceof AutomaticReviewPublishingError ? error.code : safeProviderCode(error);
    if (code === 'publishing_settings_changed') {
      await operationUpdate(reserved, {}, { $set: { status: 'BLOCKED', errorCode: code, completedAt: now }, $unset: { reservationToken: 1, reservationExpiresAt: 1 } });
      return { status: 'BLOCKED', reasonCode: code, operationId: operation._id };
    }
    // A successful PUT whose response does not contain the submitted reply is
    // ambiguous: Google may have applied the write before returning an
    // incomplete response. Preserve the operation for read-only
    // reconciliation instead of failing the draft or issuing another PUT.
    const uncertain = code === 'reply_not_confirmed' || code === 'provider_timeout' || code === 'provider_unavailable' || error?.code === 'ECONNRESET' || error?.code === 'EPIPE';
    const safeRetry = !uncertain && confirmedSafeToRetry(code, diagnostics.status) && Number(reserved.attemptCount ?? 0) < MAX_PUBLICATION_ATTEMPTS;
    const providerStatus = diagnostics.status;
    const providerCode = diagnostics.code ?? error?.code;
    const retryDecision = uncertain ? 'reconcile' : safeRetry ? 'retry' : 'stop';
    await operationUpdate(reserved, {}, { $set: { status: uncertain ? 'UNCERTAIN' : 'FAILED', errorCode: code, completedAt: now, providerStatus, providerCode, providerMessage: diagnostics.message }, $push: { attemptHistory: { attempt: reserved.attemptCount, at: now, status: uncertain ? 'UNCERTAIN' : 'FAILED', code, providerStatus, retryDecision } }, $unset: { reservationToken: 1, reservationExpiresAt: 1 } });
    console.warn('Automatic review publishing failed', { operationId: String(operation._id), workspace: String(workspaceId), attempt: reserved.attemptCount, providerStatus, providerCode, providerMessage: diagnostics.message, failureCategory: code, retryDecision });
    if (!safeRetry && !uncertain) await ReviewReplyDraft.updateOne({ _id: resolvedDraft._id, workspace: workspaceId, status: { $in: ['GENERATED', 'APPROVED'] } }, { $set: { status: 'FAILED', failureCode: code } });
    if (error instanceof AutomaticReviewPublishingError) throw error;
    throw Object.assign(new AutomaticReviewPublishingError(code, 'Google did not confirm the automatic reply.', 502), { safeRetry });
  }
}

// Reconciliation never retries a Google write. It only records a confirmed
// existing reply, or leaves the operation for an explicit operator decision.
export async function reconcileUncertainAutomaticReviewReply({ operationId, workspaceId, connectionService, reviews = googleReviewsClient, now = new Date() }) {
  const operation = await AutomaticReviewPublishingOperation.findOne({ _id: operationId, workspace: workspaceId }).lean();
  if (!operation || operation.status !== 'UNCERTAIN') return { status: operation?.status ?? 'NOT_FOUND' };
  try {
    const reviewFilter = mongoose.isObjectIdOrHexString(operation.reviewId) ? { workspace: workspaceId, googleConnection: operation.googleConnection, accountId: operation.accountId, locationId: operation.locationId, $or: [{ reviewId: operation.reviewId }, { _id: operation.reviewId }] } : { workspace: workspaceId, googleConnection: operation.googleConnection, accountId: operation.accountId, locationId: operation.locationId, reviewId: operation.reviewId };
    const review = await GoogleReview.findOne(reviewFilter).lean();
    const connection = review ? await GoogleConnection.findOne({ _id: operation.googleConnection, workspace: workspaceId }).select('_id workspace credentials reconnectRequired disconnectPending user').lean() : null;
    if (!review || !connection || connection.reconnectRequired || connection.disconnectPending || !connection.credentials || !connectionService?.withAccessToken) return { status: 'UNCERTAIN', reasonCode: 'reconciliation_unavailable' };
    const parent = `accounts/${review.accountId}/locations/${review.locationId}`;
    const reconciliationResult = await connectionService.withAccessToken(connection.user, (token) => reviews.get(token, parent, review.reviewId), { workspace: workspaceId, connectionId: String(connection._id) });
    const current = reconciliationResult?.data ?? reconciliationResult;
    if (!current?.reviewReply?.comment) return { status: 'UNCERTAIN', reasonCode: 'reply_not_confirmed' };
    const draft = await ReviewReplyDraft.findOne({ _id: operation.draft, workspace: workspaceId, googleConnection: operation.googleConnection }).select('editedReply generatedReply').lean();
    const intended = draft?.editedReply || draft?.generatedReply;
    if (!intended || current.reviewReply.comment !== intended) {
      await AutomaticReviewPublishingOperation.updateOne({ _id: operation._id, workspace: workspaceId, status: 'UNCERTAIN' }, { $set: { status: 'BLOCKED', errorCode: 'conflicting_existing_reply', completedAt: now }, $unset: { reconciliationLeaseUntil: 1 } });
      return { status: 'BLOCKED', reasonCode: 'conflicting_existing_reply' };
    }
    await ReviewReplyDraft.updateOne({ _id: operation.draft, workspace: workspaceId, googleConnection: operation.googleConnection, status: { $in: ['GENERATED', 'APPROVED', 'FAILED'] } }, { $set: { status: 'PUBLISHED', publishedAt: now, providerResult: 'reconciled' } });
    await AutomaticReviewPublishingOperation.updateOne({ _id: operation._id, workspace: workspaceId, status: 'UNCERTAIN' }, { $set: { status: 'PUBLISHED', completedAt: now, errorCode: null, providerStatus: 200 }, $unset: { reconciliationLeaseUntil: 1 } });
    return { status: 'PUBLISHED', reconciled: true, operationId: operation._id };
  } finally {
    await AutomaticReviewPublishingOperation.updateOne({ _id: operation._id, workspace: workspaceId, status: 'UNCERTAIN' }, { $unset: { reconciliationLeaseUntil: 1 }, $set: { reconciliationReason: 'reconciliation_completed' } }).catch(() => {});
  }
}
