import mongoose from 'mongoose';
import GooglePostPublicationOperation from '../models/GooglePostPublicationOperation.js';
import GooglePostAutomationSettings from '../models/GooglePostAutomationSettings.js';
import ContentDraft from '../models/ContentDraft.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import GoogleConnection from '../models/GoogleConnection.js';
import { googleLocalPostsClient } from './googleLocalPostsClient.js';
import { classifyGooglePostFailure, retryBackoff } from './googlePostRetryPolicy.js';
import { enqueueGooglePostPublicationRetry, enqueueGooglePostPublicationReconciliation } from './jobQueue.js';
import { notifySafely } from './notificationService.js';
const parent=(a,l)=>`accounts/${a}/locations/${l}`;
export async function publishGooglePostOperation({ operationId, workspaceId, expectedVersion, connectionService, posts = googleLocalPostsClient, now = new Date() }) {
  if (!mongoose.isObjectIdOrHexString(operationId) || !mongoose.isObjectIdOrHexString(workspaceId)) return { status: 'BLOCKED', reasonCode: 'invalid_operation' };
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) return { status: 'BLOCKED', reasonCode: 'invalid_operation_version' };
  const op = await GooglePostPublicationOperation.findOneAndUpdate(
    { _id: operationId, workspace: workspaceId, version: expectedVersion, status: { $in: ['QUEUED', 'SCHEDULED'] } },
    { $set: { status: 'PUBLISHING', updatedAt: now }, $inc: { attemptCount: 1 } },
    { new: true },
  ).lean();
  if (!op) return { status: 'STALE', reasonCode: 'operation_version_mismatch' };
  const [settings, link, draft, connection] = await Promise.all([
    GooglePostAutomationSettings.findOne({ workspace: workspaceId, googleConnection: op.googleConnection, accountId: op.accountId, locationId: op.locationId }).lean(),
    GoogleLocationLink.findOne({ workspace: workspaceId, googleConnection: op.googleConnection, accountResource: `accounts/${op.accountId}`, locationResource: `accounts/${op.accountId}/locations/${op.locationId}`, status: 'linked' }).lean(),
    ContentDraft.findOne({ _id: op.draft, workspace: workspaceId, googleConnection: op.googleConnection, accountId: op.accountId, locationId: op.locationId }).lean(),
    GoogleConnection.findOne({ _id: op.googleConnection, workspace: workspaceId }).select('user').lean(),
  ]);
  if (!link || !draft || !settings?.automaticPostsEnabled || settings.postMode !== 'AUTOMATIC' || settings.consentStatus !== 'GRANTED' || settings.consentVersion !== 'v1') {
    await GooglePostPublicationOperation.updateOne({ _id: op._id, status: 'PUBLISHING', version: expectedVersion }, { $set: { status: 'BLOCKED', errorReason: 'eligibility_failed' } });
    return { status: 'BLOCKED', reasonCode: 'eligibility_failed' };
  }
  if (draft.publication?.googlePostId || draft.status === 'PUBLISHED') {
    await GooglePostPublicationOperation.updateOne({ _id: op._id, status: 'PUBLISHING', version: expectedVersion }, { $set: { status: 'PUBLISHED', googlePostId: draft.publication.googlePostId, completedAt: now } });
    return { status: 'PUBLISHED', reasonCode: 'already_published' };
  }
  try {
    const result = await connectionService.withAccessToken(connection?.user, (token) => posts.create(token, parent(op.accountId, op.locationId), { topicType: draft.topicType, summary: draft.content, media: draft.media?.map((source) => ({ sourceUrl: source })) }));
    const id = result?.name || result?.id;
    if (!id) throw Object.assign(new Error('Provider response lacked post ID.'), { code: 'missing_provider_id' });
    await ContentDraft.updateOne({ _id: draft._id, workspace: workspaceId, 'publication.googlePostId': { $exists: false } }, { $set: { status: 'PUBLISHED', 'publication.googlePostId': id, 'publication.publishedAt': now } });
    await GooglePostPublicationOperation.updateOne({ _id: op._id, status: 'PUBLISHING', version: expectedVersion }, { $set: { status: 'PUBLISHED', googlePostId: id, providerStatus: 200, completedAt: now } });
    void notifySafely({ workspace: workspaceId, recipient: connection?.user, type: 'POST_PUBLISHED', title: 'Google Post published', message: 'Google confirmed a scheduled post was published.', relatedResourceType: 'google_post_operation', relatedResourceId: String(op._id) });
    return { status: 'PUBLISHED', googlePostId: id };
  } catch (error) {
    const policy = classifyGooglePostFailure(error);
    const providerStatus = Number(error?.response?.status) || undefined;
    const providerCode = error?.response?.data?.error?.status || error?.response?.data?.error?.code || error?.code || undefined;
    const attempt = Number(op.attemptCount || 1);
    const maxAttempts = 3;
    const metadata = { status: providerStatus, code: providerCode, retryAfterMs: policy.retryAfterMs || 0 };
    if (policy.retryable && attempt < maxAttempts) {
      const delay = Math.max(Number(policy.retryAfterMs) || 0, retryBackoff(attempt));
      try {
        const retryJob = await enqueueGooglePostPublicationRetry({ operationId: op._id, workspace: workspaceId, operationVersion: expectedVersion, attempt, delay });
        if (retryJob) {
          const nextRetryAt = new Date(now.getTime() + delay);
          await GooglePostPublicationOperation.updateOne({ _id: op._id, status: 'PUBLISHING', version: expectedVersion }, { $set: { status: 'QUEUED', failureClassification: policy.kind, errorReason: 'retry_queued', providerStatus, providerResponse: metadata, nextRetryAt, queueJobId: retryJob.id } });
          return { status: 'QUEUED', reasonCode: 'retry_queued', retryJobId: retryJob.id, nextRetryAt };
        }
      } catch (queueError) {
        await GooglePostPublicationOperation.updateOne({ _id: op._id, status: 'PUBLISHING', version: expectedVersion }, { $set: { status: 'FAILED', failureClassification: 'retry_enqueue_failed', errorReason: 'retry_enqueue_failed', providerStatus, providerResponse: metadata } });
        return { status: 'FAILED', reasonCode: 'retry_enqueue_failed' };
      }
    }
    const uncertain = Boolean(policy.reconcile);
    const terminalStatus = uncertain ? 'UNCERTAIN' : policy.blocked ? 'BLOCKED' : 'FAILED';
    await GooglePostPublicationOperation.updateOne({ _id: op._id, status: 'PUBLISHING', version: expectedVersion }, { $set: { status: terminalStatus, failureClassification: policy.kind, errorReason: providerCode || 'provider_error', providerStatus, providerResponse: metadata, nextRetryAt: null } });
    if (uncertain) await enqueueGooglePostPublicationReconciliation({ operationId: op._id, workspace: workspaceId }).catch(() => {});
    void notifySafely({ workspace: workspaceId, recipient: connection?.user, type: 'POST_FAILED', title: terminalStatus === 'BLOCKED' ? 'Google Post blocked' : terminalStatus === 'UNCERTAIN' ? 'Google Post reconciliation pending' : 'Google Post publication failed', message: terminalStatus === 'UNCERTAIN' ? 'Google did not confirm the result; reconciliation is required before another attempt.' : terminalStatus === 'BLOCKED' ? 'A scheduled Google Post was blocked by a safety check.' : 'A scheduled Google Post could not be published.', relatedResourceType: 'google_post_operation', relatedResourceId: String(op._id) });
    return { status: terminalStatus, reasonCode: providerCode || policy.kind };
  }
}
