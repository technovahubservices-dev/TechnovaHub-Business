import GoogleLocationLink from '../models/GoogleLocationLink.js';
import GoogleConnection from '../models/GoogleConnection.js';
import Business from '../models/Business.js';
import GoogleReview from '../models/GoogleReview.js';
import { acquireLock, releaseLock, renewLock, ReviewSyncLockError } from './reviewSyncLockService.js';
import { enqueueReviewSync } from './jobQueue.js';
import { queueSyncedReviewDrafts } from './reviewReplyBackfillService.js';
import { googleReviewsClient } from './googleReviewsClient.js';
import ReviewSyncHistory from '../models/ReviewSyncHistory.js';
import mongoose from 'mongoose';
import WorkspaceAISettings from '../models/WorkspaceAISettings.js';
import { normalizeGoogleRating } from './googleReviewRating.js';
import { upsertGoogleReview } from './googleReviewPersistenceService.js';

const safeCode = (error) => {
  if (error?.code === 'google_empty_response_unconfirmed') return error.code;
  if (error?.code === 'unexpected_response_shape') return error.code;
  const status = Number(error?.response?.status ?? error?.cause?.response?.status ?? error?.status);
  if (status === 429) return 'rate_limited';
  if (status === 401 || status === 403) return 'reauthorization_required';
  if (status >= 500) return 'provider_unavailable';
  return 'sync_failed';
};
export const reviewSyncSkipReason = (error) => error instanceof ReviewSyncLockError ? 'sync_already_running' : undefined;
export function reviewSyncRecoveryDecision({ emptyResponsePage = false, totalFetched = 0, skippedReviewCount = 0 } = {}) {
  if (emptyResponsePage) return { shouldQueue: false, diagnosticCode: 'google_empty_response_unconfirmed' };
  if (totalFetched === 0) return { shouldQueue: true, diagnosticCode: skippedReviewCount ? 'google_reviews_location_mismatch' : 'google_zero_reviews' };
  return { shouldQueue: true };
}
export function normalizeGoogleReviewsResponse(response) {
  const providerMeta = response?.__providerMeta ?? {};
  const isAxiosWrapper = response && typeof response === 'object' && !Array.isArray(response)
    && response.data && (typeof response.status === 'number' || response.headers || response.config || response.request);
  const page = isAxiosWrapper ? response.data : response;
  const nested = page && typeof page === 'object' && page.data && (typeof page.status === 'number' || page.headers);
  return {
    page: nested ? page.data : page,
    diagnostics: {
      status: Number.isInteger(response?.status) ? response.status : providerMeta.status,
      contentType: response?.headers?.['content-type'] ?? response?.headers?.get?.('content-type') ?? providerMeta.contentType ?? null,
      responseType: providerMeta.responseType ?? (response === null ? 'null' : Array.isArray(response) ? 'array' : typeof response),
      responseIsNull: providerMeta.responseIsNull ?? response === null,
      responseIsArray: providerMeta.responseIsArray ?? Array.isArray(response),
      responseKeys: providerMeta.topLevelKeys ?? Object.keys(response ?? {}).slice(0, 12),
      nestedKeys: providerMeta.nestedKeys ?? Object.keys((isAxiosWrapper ? response.data : response?.data) ?? {}).slice(0, 12),
      serializedResponseByteLength: providerMeta.serializedResponseByteLength ?? null,
      rawBodyByteLength: providerMeta.rawBodyByteLength ?? null,
      headers: providerMeta.headers ?? {},
      elapsedMs: providerMeta.elapsedMs,
      scope: providerMeta.scope,
      apiVersion: providerMeta.apiVersion,
      endpoint: providerMeta.endpoint,
      query: providerMeta.query,
      emptyResponse: Boolean(page && typeof page === 'object' && !Array.isArray(page) && Object.keys(page).length === 0),
    },
  };
}
export function reviewSyncDiagnosticsForLog(diagnostics = {}) {
  return {
    responseType: diagnostics.responseType,
    responseIsNull: diagnostics.responseIsNull,
    responseIsArray: diagnostics.responseIsArray,
    serializedResponseByteLength: diagnostics.serializedResponseByteLength ?? null,
    rawBodyByteLength: diagnostics.rawBodyByteLength ?? null,
    responseHeaders: diagnostics.headers ?? {},
    providerElapsedMs: diagnostics.elapsedMs,
    diagnosticScope: diagnostics.scope,
    ...(diagnostics.apiVersion ? { providerApiVersion: diagnostics.apiVersion } : {}),
    ...(diagnostics.endpoint ? { providerEndpoint: diagnostics.endpoint } : {}),
    ...(diagnostics.query ? { providerRequest: diagnostics.query } : {}),
  };
}
export function parseConsistentLocationLink(link) {
  const [, accountId, locationId] = String(link?.locationResource ?? '').match(/^accounts\/([^/]+)\/locations\/([^/]+)$/) || [];
  if (!accountId || !locationId || link?.accountResource !== `accounts/${accountId}`) return null;
  return { accountId, locationId };
}
function providerResponseDiagnostics(error) {
  const response = error?.response ?? error?.cause?.response;
  const data = response?.data;
  const providerMeta = error?.googleProviderMeta ?? {};
  return {
    ...providerMeta,
    status: response?.status ?? error?.status ?? providerMeta.status,
    contentType: response?.headers?.['content-type'] ?? response?.headers?.get?.('content-type') ?? providerMeta.contentType ?? null,
    responseKeys: data && typeof data === 'object' ? Object.keys(data).slice(0, 12) : (providerMeta.topLevelKeys ?? []),
    nestedKeys: data && typeof data === 'object' ? Object.keys(data.error ?? data.data ?? {}).slice(0, 12) : (providerMeta.nestedKeys ?? []),
  };
}
export function isValidGoogleReviewsPage(page) {
  if (!page || typeof page !== 'object' || Array.isArray(page)) return false;
  if (![null, Object.prototype].includes(Object.getPrototypeOf(page))) return false;
  const allowed = new Set(['reviews', 'nextPageToken', 'averageRating', 'totalReviewCount', 'totalSize']);
  const keys = Object.keys(page);
  // An empty object has no provider-declared indication that the location is
  // empty. Treat it as ambiguous so a malformed/unwrapped response cannot
  // trigger draft recovery or be reported as a successful empty sync.
  if (!keys.length || keys.some((key) => !allowed.has(key))) return false;
  return (page.reviews === undefined || (Array.isArray(page.reviews) && page.reviews.every(item => item && typeof item.name === 'string' && item.name.length > 0)))
    && (page.averageRating === undefined || (Number.isFinite(page.averageRating) && page.averageRating >= 0 && page.averageRating <= 5))
    && (page.totalReviewCount === undefined || (Number.isSafeInteger(page.totalReviewCount) && page.totalReviewCount >= 0))
    && (!(page.totalReviewCount > 0) || page.reviews?.length > 0 || Boolean(page.nextPageToken))
    && (page.nextPageToken === undefined || typeof page.nextPageToken === 'string')
    && (page.totalSize === undefined || Number.isInteger(page.totalSize));
}

export async function discoverPollableLocations() {
  const links = await GoogleLocationLink.find({ status: 'linked' }).select('workspace googleConnection accountResource locationResource').lean();
  const results = [];
  for (const link of links) {
    if (!mongoose.isObjectIdOrHexString(link.workspace) || !mongoose.isObjectIdOrHexString(link.googleConnection)) continue;
    if (!await WorkspaceAISettings.exists({ workspace: link.workspace, syncEnabled: true })) continue;
    let connection;
    try {
      connection = await GoogleConnection.findOne({ _id: link.googleConnection, workspace: link.workspace, credentials: { $exists: true }, disconnectPending: { $ne: true }, reconnectRequired: { $ne: true } }).select('_id user workspace').lean();
    } catch (error) {
      console.warn('Review polling target skipped', { stage: 'connection_lookup', errorName: error?.name, code: error?.code ?? 'connection_lookup_failed' });
      continue;
    }
    if (!connection) continue;
    const owner = await Business.findById(link.workspace).select('owner').lean();
    if (!owner) continue;
    const parsed = parseConsistentLocationLink(link);
    if (!parsed) {
      console.warn('Review polling target skipped', { stage: 'location_link_integrity', workspace: String(link.workspace), connectionId: String(link.googleConnection), code: 'account_location_resource_mismatch' });
      continue;
    }
    const { accountId, locationId } = parsed;
    results.push({ workspace: link.workspace, connectionId: connection._id, userId: connection.user, accountId, locationId });
  }
  return results;
}

export async function enqueueDiscoveredReviewSync() {
  const targets = await discoverPollableLocations();
  const jobs = [];
  const failures = [];
  let enqueuedCount = 0;
  let deduplicatedCount = 0;
  for (const target of targets) {
    try {
      const job = await enqueueReviewSync(target);
      if (job) {
        jobs.push(job);
        if (job.wasCreated) enqueuedCount += 1;
        else if (job.deduplicated) deduplicatedCount += 1;
      }
    } catch (error) {
      const safeMessage = String(error?.message ?? 'queue enqueue failed').replace(/redis:\/\/[^\s]+/gi, '[redis]').replace(/rediss:\/\/[^\s]+/gi, '[redis]').replace(/(password|token|secret)=[^\s&]+/gi, '$1=[redacted]').slice(0, 240);
      failures.push({ workspace: String(target.workspace), accountId: target.accountId, locationId: target.locationId, code: error?.code ?? 'enqueue_failed' });
      console.warn('Review polling target enqueue failed', { stage: 'enqueue_review_sync', workspace: String(target.workspace), accountId: target.accountId, locationId: target.locationId, errorName: error?.name, errorMessage: safeMessage, errorCode: error?.code ?? 'enqueue_failed' });
    }
  }
  return { targets: targets.length, jobs, enqueuedCount, deduplicatedCount, failures };
}

export function buildGoogleReviewValues({ target, connectionId, item, reviewId }) {
  const normalizedRating = normalizeGoogleRating(item.starRating);
  return {
    workspace: target.workspace,
    googleConnection: connectionId,
    accountId: target.accountId,
    locationId: target.locationId,
    reviewId,
    reviewerName: item.reviewer?.displayName ?? null,
    ...(normalizedRating === undefined ? {} : { rating: normalizedRating }),
    reviewText: item.comment ?? '',
    createTime: item.createTime ? new Date(item.createTime) : undefined,
    updateTime: item.updateTime ? new Date(item.updateTime) : undefined,
    reply: item.reviewReply ? { comment: item.reviewReply.comment, updateTime: item.reviewReply.updateTime, state: item.reviewReply.reviewReplyState } : null,
    lastSyncedAt: new Date(),
  };
}

export async function synchronizeLinkedLocation({ target, connection, reviews = googleReviewsClient }) {
  const lockTarget = { workspace: target.workspace, googleConnection: target.connectionId, accountId: target.accountId, locationId: target.locationId };
  let lock;
  try { lock = await acquireLock(lockTarget); } catch (error) { const reasonCode = reviewSyncSkipReason(error); if (reasonCode) return { status: 'SKIPPED', code: reasonCode, reasonCode }; throw error; }
  const counts = { totalFetched: 0, createdCount: 0, updatedCount: 0, unchangedCount: 0 };
  let pagesFetched = 0;
  let skippedReviewCount = 0;
  let emptyResponsePage = false;
  let leaseLost = false;
  const heartbeat = setInterval(() => { renewLock({ ...lockTarget, owner: lock.owner }).then((renewed) => { if (!renewed) leaseLost = true; }).catch(() => { leaseLost = true; }); }, 60_000);
  let history;
  try {
    history = await ReviewSyncHistory.create({
      workspace: target.workspace,
      googleConnection: target.connectionId,
      accountId: target.accountId,
      locationId: target.locationId,
      startedAt: new Date(),
      status: 'RUNNING',
      ...counts,
      paginationComplete: false,
    });
  } catch (error) {
    try { await releaseLock({ ...lockTarget, owner: lock.owner }); } catch (cleanupError) { console.error('Background review sync lock release failed', { code: cleanupError?.code ?? 'cleanup_failed' }); }
    throw error;
  }
  const finalize = async (status, code, paginationComplete) => {
    try {
      await ReviewSyncHistory.updateOne({ _id: history._id, status: 'RUNNING' }, { $set: { ...counts, status, completedAt: new Date(), paginationComplete, ...(code ? { errorCode: code } : {}) } });
    } catch (error) {
      console.error('Background review sync history update failed', { code: error?.code ?? 'history_update_failed' });
    }
  };
  try {
    const result = await connection.withAccessToken(target.userId, async (token) => {
      let pageToken;
      do {
        if (leaseLost || !await renewLock({ ...lockTarget, owner: lock.owner })) throw Object.assign(new Error('Review synchronization lock lease was lost.'), { code: 'sync_lock_lease_lost' });
        let providerResponse;
        try {
          providerResponse = await reviews.list(token, `accounts/${target.accountId}/locations/${target.locationId}`, { pageSize: 50, pageToken, orderBy: 'updateTime desc' }, { workspace: target.workspace, connectionId: target.connectionId, accountId: target.accountId, locationId: target.locationId });
        } catch (error) {
          console.warn('Review sync provider request failed', { workspace: String(target.workspace), accountId: String(target.accountId), locationId: String(target.locationId), page: pagesFetched + 1, ...providerResponseDiagnostics(error) });
          throw error;
        }
        const { page, diagnostics } = normalizeGoogleReviewsResponse(providerResponse);
        if (!isValidGoogleReviewsPage(page)) {
          const responseCode = diagnostics.emptyResponse ? 'google_empty_response_unconfirmed' : 'unexpected_response_shape';
          console.warn('Review sync provider response shape rejected', {
            workspace: String(target.workspace),
            accountId: String(target.accountId),
            locationId: String(target.locationId),
            status: diagnostics.status,
            contentType: diagnostics.contentType,
            responseKeys: diagnostics.responseKeys,
            nestedKeys: diagnostics.nestedKeys,
            ...reviewSyncDiagnosticsForLog(diagnostics),
          });
          throw Object.assign(new Error(diagnostics.emptyResponse ? 'Google returned an ambiguous empty review response.' : 'Unexpected Google reviews response shape.'), { code: responseCode });
        }
        pagesFetched += 1;
        emptyResponsePage ||= diagnostics.emptyResponse === true;
        console.info('Review sync provider page received', {
          workspace: String(target.workspace),
          accountId: String(target.accountId),
          locationId: String(target.locationId),
          page: pagesFetched,
          reviewCount: Array.isArray(page.reviews) ? page.reviews.length : 0,
          responseKeys: diagnostics.responseKeys,
          nestedKeys: diagnostics.nestedKeys,
          status: diagnostics.status,
          contentType: diagnostics.contentType,
          ...reviewSyncDiagnosticsForLog(diagnostics),
          emptyResponse: diagnostics.emptyResponse,
          hasNextPageToken: Boolean(page.nextPageToken),
        });
        for (const item of page.reviews ?? []) {
          const reviewId = item.name?.split('/').at(-1);
          const expectedPrefix = `accounts/${target.accountId}/locations/${target.locationId}/reviews/`;
          if (!reviewId || typeof item.name !== 'string' || !item.name.startsWith(expectedPrefix)) { skippedReviewCount += 1; continue; }
          counts.totalFetched += 1;
          const values = buildGoogleReviewValues({ target, connectionId: target.connectionId, item, reviewId });
          const persisted = await upsertGoogleReview({ model: GoogleReview, values });
          if (persisted.created) counts.createdCount += 1;
          else if (persisted.changed) counts.updatedCount += 1;
          else counts.unchangedCount += 1;
        }
        pageToken = page.nextPageToken;
      } while (pageToken);
      return counts;
    }, { workspace: target.workspace, connectionId: String(target.connectionId) });
    if (result.connectionStatus) { await finalize(counts.totalFetched ? 'PARTIAL' : 'FAILED', result.connectionStatus, false); return { status: counts.totalFetched ? 'PARTIAL' : 'FAILED', code: result.connectionStatus, ...counts }; }
    if (result.providerError) { const code = safeCode(result.providerError); await finalize(counts.totalFetched ? 'PARTIAL' : 'FAILED', code, false); return { status: counts.totalFetched ? 'PARTIAL' : 'FAILED', code, ...counts }; }
    await finalize('SUCCESS', undefined, true);
    const recovery = reviewSyncRecoveryDecision({ emptyResponsePage, totalFetched: counts.totalFetched, skippedReviewCount });
    if (recovery.shouldQueue) await queueSyncedReviewDrafts({ ...target, totalFetched: counts.totalFetched });
    return { status: 'SUCCESS', ...counts, pagesFetched, skippedReviewCount, ...(recovery.diagnosticCode ? { diagnosticCode: recovery.diagnosticCode } : {}) };
  } catch (error) {
    const code = safeCode(error); const status = counts.totalFetched ? 'PARTIAL' : 'FAILED';
    await finalize(status, code, false);
    return { status, code, ...counts, pagesFetched, skippedReviewCount };
  } finally {
    clearInterval(heartbeat);
    try { await releaseLock({ ...lockTarget, owner: lock.owner }); } catch (error) { console.error('Background review sync lock release failed', { code: error?.code ?? 'cleanup_failed' }); }
  }
}
