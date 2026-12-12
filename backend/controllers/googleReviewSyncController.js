import { acquireLock, releaseLock, ReviewSyncLockError } from '../services/reviewSyncLockService.js';
import ReviewSyncHistory from '../models/ReviewSyncHistory.js';
import GoogleReview from '../models/GoogleReview.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import { ConnectionResolutionError, resolveWorkspaceConnection } from '../services/googleConnectionResolver.js';
import { notifySafely } from '../services/notificationService.js';
import { googleReviewsClient } from '../services/googleReviewsClient.js';
import { normalizeGoogleRating } from '../services/googleReviewRating.js';
import { queueSyncedReviewDrafts } from '../services/reviewReplyBackfillService.js';
import { isValidGoogleReviewsPage, normalizeGoogleReviewsResponse, reviewSyncDiagnosticsForLog } from '../services/backgroundReviewSyncService.js';
const validPart = (value) => /^[A-Za-z0-9_-]{1,128}$/.test(value ?? '');
export { normalizeGoogleRating } from '../services/googleReviewRating.js';
const errorCode = (error) => {
  if (error?.code === 'google_empty_response_unconfirmed') return error.code;
  if (error?.code === 'unexpected_response_shape') return error.code;
  const status = error?.response?.status;
  if (status === 429) return 'rate_limited';
  if (status === 403) return 'permission_denied';
  if (status === 404) return 'not_found';
  if (status >= 500) return 'provider_unavailable';
  return 'provider_failed';
};
function safeProviderDiagnostics(error) {
  const response = error?.response ?? error?.cause?.response;
  const details = response?.data?.error ?? response?.data?.errors?.[0] ?? error?.errors?.[0];
  const providerMeta = error?.googleProviderMeta ?? {};
  const statusValue = response?.status ?? error?.status ?? (typeof details?.code === 'number' ? details.code : undefined);
  const numericStatus = Number(statusValue);
  const providerStatus = Number.isInteger(numericStatus) ? numericStatus : undefined;
  const providerCode = [details?.status, details?.reason, details?.code, error?.code]
    .find((value) => (typeof value === 'string' && value.trim()) || typeof value === 'number');
  return {
    ...(providerStatus === undefined ? {} : { providerStatus }),
    ...(providerCode === undefined ? {} : { providerCode: String(providerCode) }),
    ...(providerMeta.apiVersion ? { providerApiVersion: providerMeta.apiVersion } : {}),
    ...(providerMeta.endpoint ? { providerEndpoint: providerMeta.endpoint } : {}),
    ...(providerMeta.query ? { providerRequest: providerMeta.query } : {}),
    ...(providerMeta.headers ? { providerHeaders: providerMeta.headers } : {}),
  };
}
const safeErrorMessage = (error) => String(error?.message ?? 'provider request failed')
  .replace(/https?:\/\/[^\s]+/gi, '[endpoint]')
  .replace(/bearer\s+[^\s]+/gi, 'Bearer [redacted]')
  .replace(/[?&](?:access_token|refresh_token|code|state)=[^&\s]+/gi, '');

export function createGoogleReviewSyncController(connection, reviews = googleReviewsClient) {
  return async (req, res) => {
    const { accountId, locationId } = req.query;
    if (!validPart(accountId) || !validPart(locationId)) return res.status(400).json({ error: 'Choose a valid account and location.' });
    let selected;
    try {
      selected = await resolveWorkspaceConnection({ userId: req.user._id, workspaceId: req.tenant?.businessId ?? req.user.activeWorkspace, connectionId: req.query.connectionId });
    } catch (error) {
      if (error instanceof ConnectionResolutionError) return res.status(error.status).json({ error: error.message, code: error.code });
      throw error;
    }
    const workspace = req.tenant?.businessId ?? req.user.activeWorkspace;
    const link = await GoogleLocationLink.findOne({ workspace, googleConnection: selected.connectionId, locationResource: `accounts/${accountId}/locations/${locationId}`, status: 'linked' }).select('_id').lean();
    if (!link) return res.status(409).json({ error: 'The selected Google connection is not linked to this location.', code: 'connection_location_mismatch' });

    const target = { workspace, googleConnection: selected.connectionId, accountId, locationId };
    let syncLock;
    try { syncLock = await acquireLock(target); } catch (error) {
      if (error instanceof ReviewSyncLockError) return res.status(409).json({ error: 'Review synchronization is already running.', code: error.code });
      console.error('Review sync lock acquisition failed', { workspace: String(workspace), code: error?.code ?? 'unknown' });
      return res.status(500).json({ error: 'Review synchronization could not start.', code: 'sync_start_failed' });
    }

    let history;
    try {
      history = await ReviewSyncHistory.create({ ...target, startedAt: new Date(), status: 'RUNNING', totalFetched: 0, createdCount: 0, updatedCount: 0, unchangedCount: 0, paginationComplete: false });
    } catch (error) {
      try { await releaseLock({ ...target, owner: syncLock.owner }); } catch (cleanupError) { console.error('Review sync lock cleanup failed', { workspace: String(workspace), code: cleanupError?.code ?? 'unknown' }); }
      console.error('Review sync history creation failed', { workspace: String(workspace), code: error?.code ?? 'unknown' });
      return res.status(500).json({ error: 'Review synchronization could not start.', code: 'sync_start_failed' });
    }

    const counts = { totalFetched: 0, createdCount: 0, updatedCount: 0, unchangedCount: 0 };
    let providerReviewCount = 0;
    let invalidReviewCount = 0;
    let pages = 0;
    let incomplete = false;
    let failure;
    let failureStage;
    let failurePage;
    const finalize = async (status, code, complete) => {
      try { await ReviewSyncHistory.updateOne({ _id: history._id, status: 'RUNNING' }, { $set: { ...counts, status, completedAt: new Date(), paginationComplete: complete, ...(code ? { errorCode: code } : {}) } }); }
      catch (error) { console.error('Review sync history finalization failed', { workspace: String(workspace), code: error?.code ?? 'unknown' }); }
    };
    try {
      const result = await connection.withAccessToken(req.user._id, async (token) => {
        let pageToken;
        do {
          let page;
          const parent = `accounts/${accountId}/locations/${locationId}`;
          try { page = await reviews.list(token, parent, { pageSize: 50, pageToken, orderBy: 'updateTime desc' }); }
          catch (error) { if (pages > 0) { incomplete = true; failure = error; failureStage = 'google_reviews_list'; failurePage = pages + 1; break; } throw error; }
          const normalized = normalizeGoogleReviewsResponse(page);
          page = normalized.page;
          if (!isValidGoogleReviewsPage(page)) {
            const responseCode = normalized.diagnostics.emptyResponse ? 'google_empty_response_unconfirmed' : 'unexpected_response_shape';
            console.warn('Review sync provider response shape rejected', { workspace: String(workspace), accountId: String(accountId), locationId: String(locationId), status: normalized.diagnostics.status, contentType: normalized.diagnostics.contentType, responseKeys: normalized.diagnostics.responseKeys, nestedKeys: normalized.diagnostics.nestedKeys, ...reviewSyncDiagnosticsForLog(normalized.diagnostics) });
            throw Object.assign(new Error(normalized.diagnostics.emptyResponse ? 'Google returned an ambiguous empty review response.' : 'Unexpected Google reviews response shape.'), { code: responseCode });
          }
          pages += 1;
          providerReviewCount += page.reviews?.length ?? 0;
          for (const item of page.reviews ?? []) {
            const reviewId = item.name?.split('/').at(-1);
            if (!reviewId || !item.name.startsWith(`${parent}/reviews/`) || item.name !== `${parent}/reviews/${reviewId}`) { invalidReviewCount += 1; continue; }
            counts.totalFetched += 1;
            const values = { workspace, googleConnection: selected.connectionId, accountId, locationId, reviewId, reviewerName: item.reviewer?.displayName ?? null, ...(normalizeGoogleRating(item.starRating) === undefined ? {} : { rating: normalizeGoogleRating(item.starRating) }), reviewText: item.comment ?? '', createTime: item.createTime ? new Date(item.createTime) : undefined, updateTime: item.updateTime ? new Date(item.updateTime) : undefined, reply: item.reviewReply ? { comment: item.reviewReply.comment, updateTime: item.reviewReply.updateTime, state: item.reviewReply.reviewReplyState } : null, lastSyncedAt: new Date() };
            failureStage = 'review_persist'; failurePage = pages;
            const existing = await GoogleReview.findOne({ workspace, googleConnection: selected.connectionId, accountId, locationId, reviewId }).lean();
            if (!existing) { await GoogleReview.create(values); counts.createdCount += 1; void notifySafely({ workspace, recipient: req.user._id, type: 'REVIEW', title: 'New Google review', message: 'A new Google review is ready to review.', relatedResourceType: 'google_review', relatedResourceId: reviewId }); }
            else { const changed = existing.updateTime?.getTime?.() !== values.updateTime?.getTime?.() || existing.reviewText !== values.reviewText || existing.reply?.comment !== values.reply?.comment; await GoogleReview.updateOne({ _id: existing._id }, { $set: values }); changed ? counts.updatedCount += 1 : counts.unchangedCount += 1; }
          }
          pageToken = page.nextPageToken;
        } while (pageToken);
        return counts;
      }, { workspace, connectionId: selected.connectionId });
      if (result?.connectionStatus) { await finalize('FAILED', result.connectionStatus, false); return res.status(409).json({ error: 'Google connection is unavailable.', code: result.connectionStatus }); }
      if (result?.providerError) {
        failureStage = 'google_reviews_list';
        failurePage = pages + 1;
        if (!pages) throw result.providerError;
        failure = result.providerError;
        incomplete = true;
      }
      const status = incomplete ? 'PARTIAL' : 'SUCCESS';
      await finalize(status, incomplete ? errorCode(failure) : null, !incomplete);
      if (!incomplete) await queueSyncedReviewDrafts({ workspace, accountId, locationId, connectionId: selected.connectionId, totalFetched: counts.totalFetched });
      const diagnosticCode = incomplete ? errorCode(failure) : providerReviewCount === 0 ? 'google_zero_reviews' : invalidReviewCount === providerReviewCount ? 'review_ids_unparseable' : null;
      const failureDetails = incomplete ? { failureStage, failurePage, ...safeProviderDiagnostics(failure) } : {};
      return res.status(incomplete ? 502 : 200).json({ synchronized: !incomplete, status, ...counts, ...(diagnosticCode ? { diagnosticCode } : {}), ...failureDetails, ...(incomplete ? { error: 'Some review pages could not be synchronized.', code: diagnosticCode } : {}) });
    } catch (error) {
      failureStage = failureStage ?? 'review_persist'; failurePage = failurePage ?? Math.max(pages, 1);
      await finalize(pages > 0 ? 'PARTIAL' : 'FAILED', errorCode(error), false);
      return res.status(502).json({ error: 'Google reviews could not be synchronized.', code: errorCode(error), failureStage, failurePage, ...safeProviderDiagnostics(error) });
    } finally {
      try { await releaseLock({ ...target, owner: syncLock.owner }); }
      catch (error) { console.error('Review sync lock release failed', { workspace: String(workspace), code: error?.code ?? 'unknown' }); }
    }
  };
}

export function createGoogleReviewSyncOneController(connection, reviews = googleReviewsClient) {
  return async (req, res) => {
    const { accountId, locationId, reviewId } = req.query;
    if (!validPart(accountId) || !validPart(locationId) || !validPart(reviewId)) {
      return res.status(400).json({ error: 'Choose valid account, location and review identifiers.' });
    }
    const workspace = req.tenant?.businessId ?? req.user.activeWorkspace;
    let selected;
    try {
      selected = await resolveWorkspaceConnection({ userId: req.user._id, workspaceId: workspace, connectionId: req.query.connectionId });
    } catch (error) {
      if (error instanceof ConnectionResolutionError) return res.status(error.status).json({ error: error.message, code: error.code });
      throw error;
    }
    const link = await GoogleLocationLink.findOne({
      workspace,
      googleConnection: selected.connectionId,
      accountResource: `accounts/${accountId}`,
      locationResource: `accounts/${accountId}/locations/${locationId}`,
      status: 'linked',
    }).select('_id').lean();
    if (!link) return res.status(409).json({ error: 'The selected Google connection is not linked to this location.', code: 'connection_location_mismatch' });

    const parent = `accounts/${accountId}/locations/${locationId}`;
    const result = await connection.withAccessToken(req.user._id, async (token) => {
      const review = await reviews.get(token, parent, reviewId);
      if (review?.name !== `${parent}/reviews/${reviewId}`) {
        return { missing: true };
      }
      const values = {
        workspace,
        googleConnection: selected.connectionId,
        accountId,
        locationId,
        reviewId,
        reviewerName: review.reviewer?.displayName ?? null,
        ...(normalizeGoogleRating(review.starRating) === undefined ? {} : { rating: normalizeGoogleRating(review.starRating) }),
        reviewText: review.comment ?? '',
        createTime: review.createTime ? new Date(review.createTime) : undefined,
        updateTime: review.updateTime ? new Date(review.updateTime) : undefined,
        reply: review.reviewReply ? { comment: review.reviewReply.comment, updateTime: review.reviewReply.updateTime, state: review.reviewReply.reviewReplyState } : null,
        lastSyncedAt: new Date(),
      };
      const persisted = await GoogleReview.findOneAndUpdate(
        { workspace, googleConnection: selected.connectionId, accountId, locationId, reviewId },
        { $set: values, $setOnInsert: { firstSeenAt: new Date() } },
        { upsert: true, returnDocument: 'after', runValidators: true },
      ).select('_id').lean();
      return { reviewId: persisted._id };
    }, { workspace, connectionId: selected.connectionId });
    if (result.connectionStatus) return res.status(409).json({ error: 'Google connection is unavailable.', code: result.connectionStatus });
    if (result.providerError) {
      const providerError = result.providerError;
      const diagnostics = safeProviderDiagnostics(providerError);
      console.warn('Single Google review retrieval failed', { failureStage: 'google_review_get', errorName: providerError?.name, errorMessage: safeErrorMessage(providerError), ...diagnostics });
      return res.status(502).json({
        error: 'Google could not retrieve the selected review.',
        code: 'provider_failed',
        ...diagnostics,
      });
    }
    if (result.data?.missing) return res.status(404).json({ error: 'Google review was not found at this location.', code: 'review_not_found' });
    await queueSyncedReviewDrafts({ workspace, accountId, locationId, connectionId: selected.connectionId, totalFetched: 1 });
    return res.json({ review: { _id: result.data.reviewId } });
  };
}
