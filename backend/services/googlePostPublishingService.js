import mongoose from 'mongoose';
import GooglePostPublicationOperation from '../models/GooglePostPublicationOperation.js';
import GooglePostAutomationSettings from '../models/GooglePostAutomationSettings.js';
import ContentDraft from '../models/ContentDraft.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import GoogleConnection from '../models/GoogleConnection.js';
import ScheduledAction from '../models/ScheduledAction.js';
import { googleLocalPostsClient } from './googleLocalPostsClient.js';
import { classifyGooglePostFailure, retryBackoff } from './googlePostRetryPolicy.js';
import { enqueueGooglePostPublicationRetry, enqueueGooglePostPublicationReconciliation, enqueuePostPublishedEmailNotification } from './jobQueue.js';
import { notifySafely } from './notificationService.js';
import GooglePostOneTimeSchedule from '../models/GooglePostOneTimeSchedule.js';
import InstagramPublication from '../models/InstagramPublication.js';
import { readStoredDraftPayload } from './googlePostPayload.js';
import { queueOrDeliverPostPublishedEmail } from './postPublishedEmailService.js';
const parent=(a,l)=>`accounts/${a}/locations/${l}`;
const postMedia = (sourceUrl) => ({ mediaFormat: 'PHOTO', sourceUrl });
export function shouldReserveAutomatedMedia({ settings, draft } = {}) {
  return settings?.imageAutomationEnabled === true
    && draft?.aiGenerated === true
    && (!Array.isArray(draft.media) || draft.media.length === 0);
}
const payloadDiagnostics = (draft, mediaCount) => ({
  topicType: draft?.topicType,
  summaryLength: typeof draft?.content === 'string' ? draft.content.length : 0,
  mediaCount,
  mediaFormats: mediaCount ? Array.from({ length: mediaCount }, () => 'PHOTO') : [],
  hasCallToAction: Boolean(draft?.callToAction),
  hasEvent: Boolean(draft?.event),
  hasOffer: Boolean(draft?.offer),
});
const safeProviderText = (value) => String(value ?? '').replace(/https?:\/\/[^\s"']+/gi, '[url]').replace(/bearer\s+[^\s]+/ig, 'Bearer [redacted]').slice(0, 240);
const diagnosticHeaders = new Set(['x-request-id', 'x-goog-request-id', 'x-google-gfe-request-trace', 'retry-after', 'date', 'content-type']);
const readHeader = (headers, name) => {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') return headers.get(name) ?? headers.get(name.toLowerCase());
  const found = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
  return found?.[1];
};
export function normalizeGooglePostProviderError(error) {
  const body = error?.response?.data;
  const provider = body?.error && typeof body.error === 'object' ? body.error : body;
  const details = Array.isArray(provider?.details) ? provider.details : [];
  const legacyErrors = Array.isArray(provider?.errors) ? provider.errors : [];
  const first = [...details, ...legacyErrors][0] || {};
  const status = Number(error?.response?.status ?? error?.status);
  const headers = error?.response?.headers;
  return {
    httpStatus: Number.isInteger(status) ? status : undefined,
    providerCode: safeProviderText(provider?.status || provider?.reason || provider?.code || error?.code || 'provider_error'),
    providerMessage: safeProviderText(provider?.message || first.message || error?.message || 'Google Business Profile rejected the request.'),
    providerReason: typeof first.reason === 'string' ? safeProviderText(first.reason) : undefined,
    providerDomain: typeof first.domain === 'string' ? safeProviderText(first.domain) : undefined,
    providerDetails: details.slice(0, 8).map((item) => ({
      type: typeof item?.['@type'] === 'string' ? safeProviderText(item['@type']) : undefined,
      reason: typeof item?.reason === 'string' ? safeProviderText(item.reason) : undefined,
      domain: typeof item?.domain === 'string' ? safeProviderText(item.domain) : undefined,
      metadataKeys: item?.metadata && typeof item.metadata === 'object' ? Object.keys(item.metadata).slice(0, 16).sort() : [],
    })).filter((item) => item.type || item.reason || item.domain || item.metadataKeys.length),
    fieldViolations: details.flatMap((item) => Array.isArray(item?.fieldViolations) ? item.fieldViolations : []).slice(0, 8).map((item) => ({ field: safeProviderText(item?.field), description: safeProviderText(item?.description) })).filter((item) => item.field || item.description),
    headers: Object.fromEntries([...diagnosticHeaders].map((name) => [name, readHeader(headers, name)]).filter(([, value]) => value !== undefined && value !== null).map(([name, value]) => [name, safeProviderText(value)])),
  };
}
const syncOneTime = async (operation, status, errorReason, googlePostId) => { if (!operation?.oneTimeSchedule) return; const scheduleStatus = status === 'PUBLISHED' ? 'PUBLISHED' : status === 'QUEUED' ? 'QUEUED' : status === 'BLOCKED' ? 'FAILED' : status === 'FAILED' ? 'FAILED' : null; if (scheduleStatus) await GooglePostOneTimeSchedule.updateOne({ _id: operation.oneTimeSchedule, status: { $nin: ['CANCELLED', 'PUBLISHED'] } }, { $set: { status: scheduleStatus, ...(errorReason ? { errorReason } : {}), ...(googlePostId ? { googlePostId } : {}) } }).catch(() => {}); };

export async function synchronizeScheduledAction({ operation, status, googlePostId, errorReason, providerStatus }) {
  if (!operation?._id || mongoose.connection.readyState !== 1 || typeof ScheduledAction.updateOne !== 'function') return;
  const terminal = ['COMPLETED', 'FAILED', 'BLOCKED'];
  const actionStatus = status === 'PUBLISHED' ? 'COMPLETED' : status === 'BLOCKED' ? 'BLOCKED' : status === 'FAILED' ? 'FAILED' : status === 'PUBLISHING' ? 'RUNNING' : status === 'QUEUED' ? 'QUEUED' : null;
  if (!actionStatus) return;
  const update = { $set: { status: actionStatus, ...(googlePostId ? { googlePostId } : {}), ...(providerStatus ? { providerStatus } : {}), ...(errorReason ? { lastError: errorReason } : {}), ...(terminal.includes(actionStatus) ? { completedAt: new Date() } : {}) }, ...(actionStatus === 'RUNNING' ? { $inc: { attempts: 1 } } : {}) };
  await ScheduledAction.updateOne({ workspace: operation.workspace, resourceType: 'GooglePostPublicationOperation', resourceId: String(operation._id), operationVersion: operation.version, status: { $nin: ['COMPLETED', 'FAILED', 'BLOCKED', 'CANCELLED'] } }, update).catch(() => {});
}

export async function executeGooglePostPublicationJob({ job, action, connectionService, operationModel = GooglePostPublicationOperation, publish = publishGooglePostOperation }) {
  if (!job?.data) return { status: 'STALE', reasonCode: 'operation_job_missing' };
  const operationId = action ? action.resourceId : job.data.operationId;
  const workspaceId = action ? action.workspace : job.data.workspace;
  const expectedVersion = Number(job.data.operationVersion ?? job.data.version);
  if (!operationId || !workspaceId) return { status: 'STALE', reasonCode: 'operation_scope_missing' };
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) return { status: 'STALE', reasonCode: 'operation_version_missing' };
  if (action && (action.actionType !== 'GOOGLE_POST_PUBLICATION' || String(job.data.workspace) !== String(action.workspace) || Number(action.operationVersion) !== expectedVersion)) {
    return { status: 'STALE', reasonCode: 'scheduled_action_scope_or_version_mismatch' };
  }
  const operation = await operationModel.findOne({ _id: operationId, workspace: workspaceId }).select('status version').lean();
  if (!operation || !['QUEUED', 'SCHEDULED'].includes(operation.status) || Number(operation.version) !== expectedVersion) {
    return { status: 'STALE', reasonCode: 'operation_version_mismatch' };
  }
  return publish({ operationId, workspaceId, expectedVersion, connectionService });
}

export async function publishGooglePostOperation({
  operationId,
  workspaceId,
  expectedVersion,
  connectionService,
  posts = googleLocalPostsClient,
  enqueueRetry = enqueueGooglePostPublicationRetry,
  enqueueReconciliation = enqueueGooglePostPublicationReconciliation,
  notify = notifySafely,
  allowManual = false,
  mediaService = connectionService?.mediaService,
  dispatchPostPublishedEmail = queueOrDeliverPostPublishedEmail,
  enqueuePostEmail = enqueuePostPublishedEmailNotification,
  now = new Date(),
}) {
  if (!mongoose.isObjectIdOrHexString(operationId) || !mongoose.isObjectIdOrHexString(workspaceId)) return { status: 'BLOCKED', reasonCode: 'invalid_operation' };
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) return { status: 'BLOCKED', reasonCode: 'invalid_operation_version' };
  const op = await GooglePostPublicationOperation.findOneAndUpdate(
    { _id: operationId, workspace: workspaceId, version: expectedVersion, status: { $in: ['QUEUED', 'SCHEDULED'] } },
    { $set: { status: 'PUBLISHING', updatedAt: now }, $inc: { attemptCount: 1 } },
    { new: true },
  ).lean();
  if (!op) return { status: 'STALE', reasonCode: 'operation_version_mismatch' };
  await synchronizeScheduledAction({ operation: op, status: 'PUBLISHING' });
  const [settings, link, draft, connection] = await Promise.all([
    GooglePostAutomationSettings.findOne({ workspace: workspaceId, googleConnection: op.googleConnection, accountId: op.accountId, locationId: op.locationId }).lean(),
    GoogleLocationLink.findOne({ workspace: workspaceId, googleConnection: op.googleConnection, accountResource: `accounts/${op.accountId}`, locationResource: `accounts/${op.accountId}/locations/${op.locationId}`, status: 'linked' }).lean(),
    ContentDraft.findOne({ _id: op.draft, workspace: workspaceId, googleConnection: op.googleConnection, accountId: op.accountId, locationId: op.locationId }).lean(),
    GoogleConnection.findOne({ _id: op.googleConnection, workspace: workspaceId }).select('user').lean(),
  ]);
  const consentAcceptedAt = settings?.consentAcceptedAt ? new Date(settings.consentAcceptedAt) : null;
  const validConsent = settings?.consentStatus === 'GRANTED'
    && settings.consentVersion === 'v1'
    && consentAcceptedAt
    && Number.isFinite(consentAcceptedAt.getTime())
    && consentAcceptedAt <= now
    && !settings.consentRevokedAt;
  const automaticEligible = settings?.automaticPostsEnabled && settings.postMode === 'AUTOMATIC' && validConsent;
  const manualEligible = allowManual === true && op.operationType === 'MANUAL_CREATE' && draft?.approvalStatus === 'APPROVED';
  if (!link || !draft || !connection || (!automaticEligible && !manualEligible) || draft.status === 'REJECTED' || draft.approvalStatus === 'REJECTED') {
    await GooglePostPublicationOperation.updateOne({ _id: op._id, status: 'PUBLISHING', version: expectedVersion }, { $set: { status: 'BLOCKED', errorReason: 'eligibility_failed' } });
    await synchronizeScheduledAction({ operation: op, status: 'BLOCKED', errorReason: 'eligibility_failed' });
    await syncOneTime(op, 'BLOCKED', 'eligibility_failed');
    return { status: 'BLOCKED', reasonCode: 'eligibility_failed' };
  }
  if (draft.publication?.googlePostId || draft.status === 'PUBLISHED') {
    await GooglePostPublicationOperation.updateOne({ _id: op._id, status: 'PUBLISHING', version: expectedVersion }, { $set: { status: 'PUBLISHED', googlePostId: draft.publication.googlePostId, publishedAt: draft.publication.publishedAt ?? now, completedAt: now } });
    await synchronizeScheduledAction({ operation: op, status: 'PUBLISHED', googlePostId: draft.publication.googlePostId });
    await syncOneTime(op, 'PUBLISHED', undefined, draft.publication.googlePostId);
    void dispatchPostPublishedEmail({ workspaceId, eventKey: `operation:${op._id}`, operationId: op._id, googleConnection: op.googleConnection, accountId: op.accountId, locationId: op.locationId, googlePostId: draft.publication.googlePostId, publicationStatus: 'PUBLISHED', publishedAt: draft.publication.publishedAt ?? now, timezone: settings?.timezone, post: { title: draft.title, content: draft.content, topicType: draft.topicType } }, { enqueue: enqueuePostEmail, logger: console });
    return { status: 'PUBLISHED', reasonCode: 'already_published' };
  }
  let reservedMedia = null;
  const hasSelectedMedia = Boolean(op.mediaAsset);
  if (hasSelectedMedia || shouldReserveAutomatedMedia({ settings, draft })) {
    if (!mediaService?.reserve || !mediaService?.publishSource) {
      await GooglePostPublicationOperation.updateOne({ _id: op._id, status: 'PUBLISHING', version: expectedVersion }, { $set: { status: 'BLOCKED', errorReason: 'media_service_unavailable' } });
      return { status: 'BLOCKED', reasonCode: 'media_service_unavailable' };
    }
    reservedMedia = await mediaService.reserve({ workspaceId: workspaceId, publicationId: op._id, ...(hasSelectedMedia ? { mediaId: op.mediaAsset } : {}), now });
    if (!reservedMedia) {
      const reasonCode = hasSelectedMedia ? 'selected_media_unavailable' : 'media_batch_exhausted';
      await GooglePostPublicationOperation.updateOne({ _id: op._id, status: 'PUBLISHING', version: expectedVersion }, { $set: { status: 'BLOCKED', errorReason: reasonCode } });
      void notify({ workspace: workspaceId, recipient: connection?.user, type: hasSelectedMedia ? 'POST_SELECTED_MEDIA_UNAVAILABLE' : 'POST_MEDIA_EXHAUSTED', title: hasSelectedMedia ? 'Selected Google Post image unavailable' : 'New Google Post images required', message: hasSelectedMedia ? 'The selected Google Drive image is no longer available for publication.' : 'Image-based post automation is paused until a new batch of at least 10 images is uploaded.', relatedResourceType: 'google_post_operation', relatedResourceId: String(op._id) });
      return { status: 'BLOCKED', reasonCode };
    }
    await GooglePostPublicationOperation.updateOne({ _id: op._id, status: 'PUBLISHING', version: expectedVersion }, { $set: { mediaAsset: reservedMedia._id } });
  }
  let providerPayload;
  try {
    // Manual creation and scheduled publication share the same Google Local
    // Posts client call: the worker only supplies persisted draft content and
    // the workspace-owned target to `posts.create`.
    const storedPayload = readStoredDraftPayload(draft);
    if (storedPayload.error) throw Object.assign(new Error(storedPayload.error), { code: 'invalid_persisted_post' });
    const media = [...(storedPayload.post.media ?? [])];
    if (reservedMedia) media.push(postMedia(mediaService.publishSource(reservedMedia)));
    providerPayload = { ...storedPayload.post, media };
    const response = await connectionService.withAccessToken(
      connection.user,
      (token) => posts.create(token, parent(op.accountId, op.locationId), providerPayload),
      { workspace: workspaceId, connectionId: String(op.googleConnection) },
    );
    // withAccessToken deliberately wraps provider results as { data } and
    // returns provider failures as { providerError }. Mirror the manual
    // controller's handling so successful IDs and retry classifications are
    // read from the actual Google response.
    if (response?.connectionStatus) throw Object.assign(new Error('Google connection requires attention.'), { status: 401, code: response.connectionStatus });
    if (response?.providerError) throw response.providerError;
    const providerPost = response?.data;
    const id = providerPost?.name || providerPost?.id;
    if (!id) throw Object.assign(new Error('Provider response lacked post ID.'), { code: 'missing_provider_id' });
    const draftUpdate = await ContentDraft.updateOne({ _id: draft._id, workspace: workspaceId, googleConnection: op.googleConnection, accountId: op.accountId, locationId: op.locationId, status: { $nin: ['PUBLISHED', 'REJECTED'] }, 'publication.googlePostId': { $exists: false } }, { $set: { status: 'PUBLISHED', 'publication.googlePostId': id, 'publication.publishedAt': now, lastPublishingError: null } });
    if (draftUpdate.matchedCount === 0) throw Object.assign(new Error('Draft publication could not be persisted.'), { code: 'draft_publish_persist_failed' });
    const operationUpdate = await GooglePostPublicationOperation.updateOne({ _id: op._id, status: 'PUBLISHING', version: expectedVersion }, { $set: { status: 'PUBLISHED', googlePostId: id, providerStatus: 200, publishedAt: now, completedAt: now } });
    if (operationUpdate.matchedCount === 0) throw Object.assign(new Error('Publication operation state changed before completion.'), { code: 'operation_publish_persist_failed' });
    if (reservedMedia) {
      let instagram = op.instagramPublication
        ? await InstagramPublication.findOne({ _id: op.instagramPublication, workspace: workspaceId }).select('status').lean().catch(() => null)
        : null;
      if (!instagram) instagram = await InstagramPublication.findOne({ googlePostOperation: op._id, workspace: workspaceId }).select('status').lean().catch(() => null);
      const instagramStillNeedsMedia = instagram && !['PUBLISHED', 'FAILED', 'CANCELLED'].includes(instagram.status);
      if (!instagramStillNeedsMedia) await mediaService.consume({ workspaceId, publicationId: op._id, now, driveScope: { userId: connection.user, workspaceId, connectionId: op.googleConnection } });
    }
    await synchronizeScheduledAction({ operation: op, status: 'PUBLISHED', googlePostId: id, providerStatus: 200 });
    await syncOneTime(op, 'PUBLISHED', undefined, id);
    void notify({ workspace: workspaceId, recipient: connection?.user, type: 'POST_PUBLISHED', title: 'Google Post published', message: 'Google confirmed a scheduled post was published.', relatedResourceType: 'google_post_operation', relatedResourceId: String(op._id) });
    void dispatchPostPublishedEmail({ workspaceId, eventKey: `operation:${op._id}`, operationId: op._id, googleConnection: op.googleConnection, accountId: op.accountId, locationId: op.locationId, googlePostId: id, publicationStatus: 'PUBLISHED', publishedAt: now, timezone: settings?.timezone, post: { title: draft.title, content: draft.content, topicType: draft.topicType } }, { enqueue: enqueuePostEmail, logger: console });
    return { status: 'PUBLISHED', googlePostId: id };
  } catch (error) {
    if (reservedMedia && String(error?.code || '').startsWith('drive_media_source_')) {
      await mediaService.release({ workspaceId, publicationId: op._id }).catch(() => {});
      await GooglePostPublicationOperation.updateOne({ _id: op._id, status: 'PUBLISHING', version: expectedVersion }, { $set: { status: 'BLOCKED', errorReason: error.code } });
      void notify({ workspace: workspaceId, recipient: connection?.user, type: 'POST_MEDIA_BLOCKED', title: 'Image-based post automation paused', message: 'Configure the public API origin and media proxy signing secret before image-based automation can publish.', relatedResourceType: 'google_post_operation', relatedResourceId: String(op._id) });
      return { status: 'BLOCKED', reasonCode: error.code };
    }
    const policy = classifyGooglePostFailure(error);
    const provider = normalizeGooglePostProviderError(error);
    const providerStatus = provider.httpStatus;
    const providerCode = provider.providerCode;
    const attempt = Number(op.attemptCount || 1);
    const maxAttempts = 3;
    const metadata = { status: providerStatus, code: providerCode, message: provider.providerMessage, reason: provider.providerReason, domain: provider.providerDomain, details: provider.providerDetails, fieldViolations: provider.fieldViolations, headers: provider.headers, retryAfterMs: policy.retryAfterMs || 0 };
    console.warn('Google Post publication provider failure', {
      stage: 'google_local_post_create',
      apiVersion: 'v4',
      method: 'POST',
      resource: `accounts/${op.accountId}/locations/${op.locationId}/localPosts`,
      operationId: String(op._id),
      draftId: String(draft?._id || op.draft),
      workspace: String(workspaceId),
      accountId: String(op.accountId),
      locationId: String(op.locationId),
      attempt,
      providerStatus,
      providerCode,
      providerMessage: provider.providerMessage,
      providerReason: provider.providerReason,
      providerDomain: provider.providerDomain,
      providerDetails: provider.providerDetails,
      fieldViolations: provider.fieldViolations,
      payload: payloadDiagnostics(draft, providerPayload?.media?.length ?? 0),
    });
    if (policy.retryable && attempt < maxAttempts) {
      const delay = Math.max(Number(policy.retryAfterMs) || 0, retryBackoff(attempt));
      try {
        const retryJob = await enqueueRetry({ operationId: op._id, workspace: workspaceId, operationVersion: expectedVersion, attempt, delay });
        if (retryJob) {
          const nextRetryAt = new Date(now.getTime() + delay);
          await GooglePostPublicationOperation.updateOne({ _id: op._id, status: 'PUBLISHING', version: expectedVersion }, { $set: { status: 'QUEUED', failureClassification: policy.kind, errorReason: 'retry_queued', providerStatus, providerResponse: metadata, nextRetryAt, queueJobId: retryJob.id } });
          await synchronizeScheduledAction({ operation: op, status: 'QUEUED', errorReason: 'retry_queued', providerStatus });
          await syncOneTime(op, 'QUEUED');
          return { status: 'QUEUED', reasonCode: 'retry_queued', retryJobId: retryJob.id, nextRetryAt };
        }
      } catch (queueError) {
        await GooglePostPublicationOperation.updateOne({ _id: op._id, status: 'PUBLISHING', version: expectedVersion }, { $set: { status: 'FAILED', failureClassification: 'retry_enqueue_failed', errorReason: 'retry_enqueue_failed', providerStatus, providerResponse: metadata } });
        await synchronizeScheduledAction({ operation: op, status: 'FAILED', errorReason: 'retry_enqueue_failed', providerStatus });
        await syncOneTime(op, 'FAILED', 'retry_enqueue_failed');
        return { status: 'FAILED', reasonCode: 'retry_enqueue_failed' };
      }
    }
    const uncertain = Boolean(policy.reconcile);
    if (reservedMedia) await mediaService.release({ workspaceId, publicationId: op._id }).catch(() => {});
    const terminalStatus = uncertain ? 'UNCERTAIN' : policy.blocked ? 'BLOCKED' : 'FAILED';
    await GooglePostPublicationOperation.updateOne({ _id: op._id, status: 'PUBLISHING', version: expectedVersion }, { $set: { status: terminalStatus, failureClassification: policy.kind, errorReason: providerCode || 'provider_error', providerStatus, providerResponse: metadata, nextRetryAt: null } });
    await synchronizeScheduledAction({ operation: op, status: terminalStatus, errorReason: providerCode || 'provider_error', providerStatus });
    await syncOneTime(op, terminalStatus, providerCode || 'provider_error');
    await ContentDraft.updateOne({ _id: draft._id, workspace: workspaceId, googleConnection: op.googleConnection, accountId: op.accountId, locationId: op.locationId, status: { $ne: 'PUBLISHED' } }, { $set: { lastPublishingError: terminalStatus === 'UNCERTAIN' ? 'Publication outcome is being reconciled.' : terminalStatus === 'BLOCKED' ? 'Publication was blocked by a safety check.' : 'Google did not accept the publication request.' } }).catch(() => {});
    if (uncertain) await enqueueReconciliation({ operationId: op._id, workspace: workspaceId }).catch(() => {});
    void notify({ workspace: workspaceId, recipient: connection?.user, type: 'POST_FAILED', title: terminalStatus === 'BLOCKED' ? 'Google Post blocked' : terminalStatus === 'UNCERTAIN' ? 'Google Post reconciliation pending' : 'Google Post publication failed', message: terminalStatus === 'UNCERTAIN' ? 'Google did not confirm the result; reconciliation is required before another attempt.' : terminalStatus === 'BLOCKED' ? 'A scheduled Google Post was blocked by a safety check.' : 'A scheduled Google Post could not be published.', relatedResourceType: 'google_post_operation', relatedResourceId: String(op._id) });
    return { status: terminalStatus, reasonCode: providerCode || policy.kind };
  }
}
