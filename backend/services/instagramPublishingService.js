import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import InstagramPublication from '../models/InstagramPublication.js';
import GooglePostPublicationOperation from '../models/GooglePostPublicationOperation.js';
import GoogleConnection from '../models/GoogleConnection.js';
import { InstagramGraphError } from './instagramGraphService.js';

const LEASE_MS = 120_000;
const MAX_ATTEMPTS = 3;
const ACCOUNT_PERMISSION_ERROR = 'INSTAGRAM_ACCOUNT_PERMISSION_MISMATCH';
const safeMessage = (value) => String(value ?? 'Instagram publication failed.')
  .replace(/bearer\s+[^\s]+/gi, 'Bearer [redacted]')
  .replace(/https?:\/\/[^\s]+/gi, '[endpoint]')
  .replace(/\b(?:token|secret|password|api[_-]?key)[=:][^\s]+/gi, '$1=[redacted]')
  .slice(0, 240);

function privateAddress(value) {
  const address = String(value || '').replace(/^\[|\]$/g, '');
  if (net.isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (net.isIP(address) === 6) return address === '::1' || address === '::' || address.toLowerCase().startsWith('fc') || address.toLowerCase().startsWith('fd') || address.toLowerCase().startsWith('fe80:');
  return false;
}

export async function validateInstagramImageUrl(value, { fetchImpl = globalThis.fetch, lookupImpl = lookup, probe = true } = {}) {
  let url;
  try { url = new URL(String(value || '')); } catch { throw Object.assign(new Error('A valid image URL is required.'), { code: 'image_url_invalid', status: 400 }); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || !url.hostname || ['localhost', 'localhost.localdomain'].includes(url.hostname.toLowerCase()) || url.hostname.endsWith('.local')) {
    throw Object.assign(new Error('The image URL must be a public HTTPS URL without credentials.'), { code: 'image_url_not_public', status: 400 });
  }
  if (privateAddress(url.hostname)) throw Object.assign(new Error('Private and local image URLs are not allowed.'), { code: 'image_url_not_public', status: 400 });
  if (!probe) return url.href;
  try {
    const addresses = await lookupImpl(url.hostname, { all: true, verbatim: true });
    if (!addresses.length || addresses.some((entry) => privateAddress(entry.address))) throw new Error('private address');
  } catch {
    throw Object.assign(new Error('The image host could not be resolved as a public host.'), { code: 'image_url_unreachable', status: 400 });
  }
  if (typeof fetchImpl !== 'function') throw Object.assign(new Error('Image accessibility could not be verified.'), { code: 'image_url_unreachable', status: 503 });
  let response;
  try { response = await fetchImpl(url, { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(10_000) }); }
  catch { throw Object.assign(new Error('Meta must be able to retrieve the image over HTTPS.'), { code: 'image_url_unreachable', status: 400 }); }
  if (!response?.ok) throw Object.assign(new Error('Meta must be able to retrieve the image over HTTPS.'), { code: 'image_url_unreachable', status: 400 });
  const contentType = response.headers?.get?.('content-type') || response.headers?.['content-type'] || '';
  if (!/^image\/jpe?g(?:;|$)/i.test(String(contentType))) throw Object.assign(new Error('Instagram image posts require a JPEG image.'), { code: 'image_format_invalid', status: 400 });
  const length = Number(response.headers?.get?.('content-length') || response.headers?.['content-length']);
  if (Number.isFinite(length) && length > 5 * 1024 * 1024) throw Object.assign(new Error('The image must be no larger than 5 MB.'), { code: 'image_file_too_large', status: 400 });
  return url.href;
}

function errorDetails(error, retryable = false) {
  return {
    code: error?.code || 'instagram_publication_failed',
    message: safeMessage(error?.safeMessage || error?.message || 'Instagram publication failed.'),
    ...(error?.providerCode ? { providerCode: safeMessage(error.providerCode) } : {}),
    ...(error?.providerSubcode ? { providerSubcode: safeMessage(error.providerSubcode) } : {}),
    ...(error?.providerType ? { providerType: safeMessage(error.providerType) } : {}),
    ...(error?.fbtraceId ? { fbtraceId: safeMessage(error.fbtraceId) } : {}),
    ...(error?.permission ? { permission: safeMessage(error.permission) } : {}),
    ...(error?.instagramAccountId ? { instagramAccountId: safeMessage(error.instagramAccountId) } : {}),
    ...(Array.isArray(error?.permissionTargets) ? { permissionTargets: error.permissionTargets.map(safeMessage).slice(0, 100) } : {}),
    ...(error?.reasonCode ? { reasonCode: safeMessage(error.reasonCode) } : {}),
    ...(Number.isInteger(error?.status) ? { httpStatus: error.status } : {}),
    retryable: Boolean(retryable),
  };
}

function granularPermission(data, permission) {
  const scopes = Array.isArray(data?.scopes) ? data.scopes.map(String) : null;
  const entry = Array.isArray(data?.granular_scopes)
    ? data.granular_scopes.find((item) => String(item?.scope || '') === permission)
    : null;
  const targets = Array.isArray(entry?.target_ids)
    ? entry.target_ids.map(String).filter(Boolean).slice(0, 100)
    : [];
  return {
    granted: scopes === null || scopes.includes(permission),
    targetIds: targets,
    targetStatus: targets.length ? 'AVAILABLE' : 'UNAVAILABLE',
  };
}

export function validateInstagramAccountPermission(debug, accountId) {
  const selectedAccountId = String(accountId || '').trim();
  const contentPublish = granularPermission(debug, 'instagram_content_publish');
  const basic = granularPermission(debug, 'instagram_basic');

  if (!contentPublish.granted) {
    throw Object.assign(new Error(`Instagram account ${selectedAccountId} is not covered by the effective instagram_content_publish permission.`), {
      code: ACCOUNT_PERMISSION_ERROR,
      status: 403,
      permission: 'instagram_content_publish',
      instagramAccountId: selectedAccountId,
      permissionTargets: contentPublish.targetIds,
      permissionTargetStatus: contentPublish.targetStatus,
      reasonCode: 'permission_missing',
    });
  }
  if (contentPublish.targetIds.length && !contentPublish.targetIds.includes(selectedAccountId)) {
    throw Object.assign(new Error(`Instagram account ${selectedAccountId} is not covered by instagram_content_publish permission targets: ${contentPublish.targetIds.join(', ')}.`), {
      code: ACCOUNT_PERMISSION_ERROR,
      status: 403,
      permission: 'instagram_content_publish',
      instagramAccountId: selectedAccountId,
      permissionTargets: contentPublish.targetIds,
      permissionTargetStatus: contentPublish.targetStatus,
      reasonCode: 'target_mismatch',
    });
  }
  if (basic.targetIds.length && !basic.targetIds.includes(selectedAccountId)) {
    throw Object.assign(new Error(`Instagram account ${selectedAccountId} is not covered by instagram_basic permission targets: ${basic.targetIds.join(', ')}.`), {
      code: ACCOUNT_PERMISSION_ERROR,
      status: 403,
      permission: 'instagram_basic',
      instagramAccountId: selectedAccountId,
      permissionTargets: basic.targetIds,
      permissionTargetStatus: basic.targetStatus,
      reasonCode: 'target_mismatch',
    });
  }
  return {
    allowed: true,
    instagramAccountId: selectedAccountId,
    checks: {
      instagram_content_publish: { status: contentPublish.targetStatus, targetIds: contentPublish.targetIds },
      instagram_basic: { status: basic.targetStatus, targetIds: basic.targetIds },
    },
  };
}

async function releaseOrFail(model, publication, leaseId, error, { retry, now }) {
  const details = errorDetails(error, retry);
  const filter = { _id: publication._id, workspace: publication.workspace, leaseId, status: 'PROCESSING' };
  if (retry) {
    await model.updateOne(filter, { $set: { status: 'SCHEDULED', error: details, scheduledAt: now, heartbeatAt: null }, $unset: { leaseId: 1, leaseExpiresAt: 1 } });
  } else {
    await model.updateOne(filter, { $set: { status: 'FAILED', error: details, heartbeatAt: null }, $unset: { leaseId: 1, leaseExpiresAt: 1 } });
  }
  return details;
}

async function finalizeDriveMedia({ publication, workspaceId, connection, driveMediaService }) {
  if (publication?.mediaProvider !== 'GOOGLE_DRIVE' || !driveMediaService?.consume) return;
  const owner = connection?.user
    ? connection
    : await GoogleConnection.findOne({ _id: publication.googleConnection, workspace: workspaceId }).select('user').lean().catch(() => null);
  if (!owner?.user) return;
  let reservationId = publication.googlePostOperation || publication._id;
  if (publication.googlePostOperation) {
    const googleOperation = await GooglePostPublicationOperation.findOne({ _id: publication.googlePostOperation, workspace: workspaceId }).select('status').lean().catch(() => null);
    if (googleOperation && ['SCHEDULED', 'QUEUED', 'PUBLISHING'].includes(googleOperation.status)) return;
    reservationId = publication.googlePostOperation;
  }
  await driveMediaService.consume({
    workspaceId,
    publicationId: reservationId,
    driveScope: { userId: owner.user, workspaceId, connectionId: publication.googleConnection, legacyConnection: false },
  }).catch(() => {});
}

async function waitForReady(graph, token, containerId, sleep) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const status = await graph.containerStatus(token, containerId);
    if (!status || ['FINISHED', 'PUBLISHED'].includes(status)) return status;
    if (['ERROR', 'EXPIRED'].includes(status)) throw Object.assign(new Error(`Instagram media container is ${status.toLowerCase()}.`), { code: `container_${status.toLowerCase()}`, status: 502 });
    await sleep(1000);
  }
  throw Object.assign(new Error('Instagram media container did not become ready in time.'), { code: 'container_timeout', status: 504, retryable: true });
}

export async function publishInstagramPublication({ publicationId, workspaceId, connectionService, driveMediaService, publicationModel = InstagramPublication, fetchImpl = globalThis.fetch, lookupImpl = lookup, now = () => new Date(), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), attempt = 0, maxAttempts = MAX_ATTEMPTS } = {}) {
  if (!publicationId || !workspaceId || !connectionService?.access) return { status: 'FAILED', reasonCode: 'instagram_publication_scope_missing' };
  const current = now();
  const leaseId = randomUUID();
  const publication = await publicationModel.findOneAndUpdate({ _id: publicationId, workspace: workspaceId, scheduledAt: { $lte: current }, $or: [{ status: 'SCHEDULED' }, { status: 'PROCESSING', leaseExpiresAt: { $lte: current } }] }, { $set: { status: 'PROCESSING', leaseId, leaseExpiresAt: new Date(current.getTime() + LEASE_MS), heartbeatAt: current, lastAttemptAt: current }, $inc: { attemptCount: 1 } }, { new: true }).lean();
  if (!publication) {
    const existing = await publicationModel.findOne({ _id: publicationId, workspace: workspaceId }).select('status instagramMediaId error').lean();
    if (existing?.status === 'PUBLISHED') return { status: 'PUBLISHED', reasonCode: 'already_published', instagramMediaId: existing.instagramMediaId };
    return { status: existing?.status || 'STALE', reasonCode: 'publication_claim_not_available' };
  }

  const retryAllowed = Boolean(attempt < maxAttempts - 1);
  try {
    const result = await connectionService.access(workspaceId, publication.instagramConnection, async ({ connection, token }) => {
      const graph = connectionService.graphService;
      let imageUrl = publication.mediaUrl;
      if (publication.mediaAsset) {
        if (!driveMediaService?.refreshForPublication) throw Object.assign(new Error('Google Drive media storage is not configured for this Instagram publication.'), { code: 'instagram_drive_not_configured', status: 503 });
        const refreshed = await driveMediaService.refreshForPublication({
          workspaceId,
          assetId: publication.mediaAsset,
          googleConnectionId: publication.googleConnection,
          driveFileId: publication.driveFileId,
          ...(publication.googlePostOperation ? { publicationId: publication.googlePostOperation } : {}),
        });
        imageUrl = refreshed.url;
        const persistedUrl = await publicationModel.updateOne({ _id: publication._id, workspace: workspaceId, leaseId, status: 'PROCESSING' }, { $set: { mediaUrl: imageUrl } });
        if (persistedUrl?.matchedCount !== undefined && persistedUrl.matchedCount !== 1) throw Object.assign(new Error('The Instagram publication lease was lost before media validation.'), { code: 'publication_lease_lost', status: 409 });
      }
      imageUrl = await validateInstagramImageUrl(imageUrl, { fetchImpl, lookupImpl });
      let containerId = publication.providerContainerId;
      if (!containerId) {
        if (typeof graph.debugToken === 'function') {
          const debug = await graph.debugToken(token);
          validateInstagramAccountPermission(debug, connection.instagramAccountId);
        }
        try {
          const limit = await graph.publishingLimit(token, connection.instagramAccountId);
          const used = Number(limit?.data?.quota_usage ?? limit?.quota_usage);
          if (Number.isFinite(used) && used >= 50) throw Object.assign(new Error('Instagram publishing limit reached for this account.'), { code: 'instagram_rate_limit', status: 429, retryable: false });
        } catch (error) {
          if (error?.retryable || error?.rateLimited || error?.authRequired || error?.code === 'instagram_rate_limit') throw error;
          // Some Meta configurations do not expose the optional quota endpoint.
          // The publish endpoint remains authoritative in that case.
        }
        const container = await graph.createMediaContainer(token, connection.instagramAccountId, { imageUrl, caption: publication.caption });
        containerId = container.id;
        await publicationModel.updateOne({ _id: publication._id, workspace: workspaceId, leaseId, status: 'PROCESSING' }, { $set: { providerContainerId: containerId, heartbeatAt: new Date() } });
      }
      try { await waitForReady(graph, token, containerId, sleep); }
      catch (error) {
        // Image containers can be published without a status round-trip on
        // Meta configurations where the status edge is not exposed.
        const optionalStatusUnavailable = error?.code === 'provider_invalid_response'
          || (error?.code === 'instagram_provider_error' && [400, 404, 405].includes(Number(error?.status)));
        if (error?.authRequired || error?.rateLimited || error?.retryable || !optionalStatusUnavailable) throw error;
      }
      const published = await graph.publishContainer(token, connection.instagramAccountId, containerId);
      return { containerId, mediaId: published.id, connection };
    });
    const updated = await publicationModel.findOneAndUpdate({ _id: publication._id, workspace: workspaceId, leaseId, status: 'PROCESSING' }, { $set: { status: 'PUBLISHED', providerContainerId: result.containerId, instagramMediaId: result.mediaId, publishedAt: now(), heartbeatAt: null }, $unset: { leaseId: 1, leaseExpiresAt: 1, error: 1 } }, { new: true }).lean();
    if (!updated) return { status: 'STALE', reasonCode: 'publication_lease_lost' };
    await finalizeDriveMedia({ publication: updated, workspaceId, connection: result.connection || { user: null }, driveMediaService });
    return { status: 'PUBLISHED', publication: updated };
  } catch (error) {
    const retry = Boolean(error?.retryable) && retryAllowed;
    const details = await releaseOrFail(publicationModel, publication, leaseId, error, { retry, now: current });
    if (!retry) await finalizeDriveMedia({ publication, workspaceId, driveMediaService });
    if (retry) throw Object.assign(new Error(details.message), { code: details.code, retryable: true, providerCode: details.providerCode, status: details.httpStatus });
    return { status: 'FAILED', reasonCode: details.code, error: details };
  }
}

export async function recoverStaleInstagramPublications({ publicationModel = InstagramPublication, enqueue, now = () => new Date(), limit = 50 } = {}) {
  const stale = await publicationModel.find({ status: 'PROCESSING', leaseExpiresAt: { $lte: now() } }).select('_id workspace').limit(limit).lean();
  let recovered = 0;
  for (const publication of stale) {
    const result = await publicationModel.updateOne({ _id: publication._id, workspace: publication.workspace, status: 'PROCESSING', leaseExpiresAt: { $lte: now() } }, { $set: { status: 'SCHEDULED', scheduledAt: now(), error: { code: 'worker_lease_recovered', message: 'The previous Instagram worker attempt stopped before completion.', retryable: true } }, $unset: { leaseId: 1, leaseExpiresAt: 1, heartbeatAt: 1 } });
    if (result.modifiedCount === 1) { recovered += 1; await enqueue?.({ publicationId: publication._id, workspace: publication.workspace }); }
  }
  return { recovered };
}
