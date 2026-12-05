import GooglePostPublicationOperation from '../models/GooglePostPublicationOperation.js';
import GooglePostAutomationSettings from '../models/GooglePostAutomationSettings.js';
import GoogleConnection from '../models/GoogleConnection.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import { reconcileGooglePostOperation } from './googlePostReconciliationService.js';

const STALE_MS = 15 * 60 * 1000;

export async function discoverEligibleGooglePostWorkspaces({ limit = 50, afterId, settingsModel = GooglePostAutomationSettings, connectionModel = GoogleConnection, linkModel = GoogleLocationLink } = {}) {
  const pageSize = Math.min(100, Math.max(1, Number(limit) || 50));
  const now = new Date();
  const filter = { automaticPostsEnabled: true, postMode: 'AUTOMATIC', consentStatus: 'GRANTED', consentVersion: 'v1', consentAcceptedAt: { $lte: now }, $or: [{ consentRevokedAt: null }, { consentRevokedAt: { $exists: false } }], ...(afterId ? { _id: { $gt: afterId } } : {}) };
  let settings;
  try {
    settings = await settingsModel.find(filter).sort({ _id: 1 }).limit(pageSize).lean();
  } catch (error) {
    return { workspaces: [], hasMore: true, nextAfterId: afterId, error: { name: error?.name, code: error?.code ?? 'workspace_discovery_failed' } };
  }
  const workspaces = [];
  for (const setting of settings) {
    if (!setting.workspace || !setting.googleConnection || !setting.accountId || !setting.locationId) continue;
    try {
      const connection = await connectionModel.findOne({ _id: setting.googleConnection, workspace: setting.workspace, credentials: { $exists: true }, disconnectPending: { $ne: true }, reconnectRequired: { $ne: true } }).select('_id workspace user').lean();
      if (!connection) continue;
      const link = await linkModel.findOne({ workspace: setting.workspace, googleConnection: setting.googleConnection, accountResource: `accounts/${setting.accountId}`, locationResource: `accounts/${setting.accountId}/locations/${setting.locationId}`, status: 'linked' }).select('_id workspace googleConnection accountResource locationResource').lean();
      if (link) workspaces.push({ workspaceId: String(setting.workspace), connectionId: String(setting.googleConnection), accountId: setting.accountId, locationId: setting.locationId });
    } catch {
      // A broken target must not prevent unrelated workspaces on this page.
    }
  }
  return { workspaces, hasMore: settings.length === pageSize, nextAfterId: settings.at(-1)?._id };
}

export async function recoverStaleGooglePostOperations({ workspaceId, connectionService, posts, queue, now = new Date(), limit = 50, lockLost = () => false, operationModel = GooglePostPublicationOperation }) {
  if (!workspaceId) throw Object.assign(new Error('workspaceId is required for recovery.'), { code: 'recovery_workspace_required' });
  const cutoff = new Date(now.getTime() - STALE_MS);
  const candidates = await operationModel.find({ workspace: workspaceId, operationType: 'CREATE', $or: [{ status: 'PUBLISHING', updatedAt: { $lt: cutoff } }, { status: 'UNCERTAIN' }, { status: 'RECONCILIATION_PENDING' }] }).sort('updatedAt').limit(limit).lean();
  const queued = await operationModel.find({ workspace: workspaceId, operationType: 'CREATE', status: { $in: ['QUEUED', 'SCHEDULED'] }, version: { $gte: 1 } }).sort('scheduledAt').limit(limit).lean();
  const reconstructed = [];
  for (const operation of queued) {
    if (lockLost()) break;
    const job = await reconstructGooglePostJob({ operation, queue });
    if (job?.state === 'completed') {
      await operationModel.updateOne({ _id: operation._id, workspace: workspaceId, version: operation.version, status: { $in: ['QUEUED', 'SCHEDULED'] } }, { $set: { status: 'RECONCILIATION_PENDING', reconciliationStatus: 'COMPLETED_JOB_UNCONFIRMED' } });
      if (queue?.add) {
        const reconcileId = `google-post-reconcile-${operation._id}-${operation.version}`;
        await queue.add('GOOGLE_POST_RECONCILE', { operationId: String(operation._id), workspace: String(workspaceId), operationVersion: Number(operation.version) }, { jobId: reconcileId, attempts: 1 });
      }
    } else if (job) reconstructed.push(String(operation._id));
  }
  const results = [];
  for (const operation of candidates) {
    if (lockLost()) break;
    if (operation.status === 'PUBLISHING') await operationModel.updateOne({ _id: operation._id, workspace: workspaceId, status: 'PUBLISHING', updatedAt: operation.updatedAt }, { $set: { status: 'RECONCILIATION_PENDING', reconciliationStatus: 'STALE_PUBLISHING' } });
    results.push(await reconcileGooglePostOperation({ operationId: operation._id, workspaceId, connectionService, posts, now }));
  }
  return { inspected: candidates.length, reconstructed: reconstructed.length, reconstructedOperationIds: reconstructed, results };
}

export function retryDelay(attempt, base = 5000, max = 5 * 60 * 1000, random = Math.random()) { const bounded = Math.min(max, base * (2 ** Math.max(0, attempt))); return Math.min(max, Math.floor(bounded * (0.8 + Math.min(1, Math.max(0, random)) * 0.4))); }

export function startGooglePostRecoveryScheduler({ intervalMs = 60_000, recover = async () => {}, logger = console, redis, lockKey = 'technovahub:google-post-recovery', lockToken = `${process.pid}-${Math.random()}`, lockTtlMs = 120_000 } = {}) {
  let running = false;
  const tick = async () => { if (running) return; running = true; let locked = false; let heartbeat; let lost = false; try { locked = await acquireRecoveryLock(redis, lockKey, lockToken, lockTtlMs); if (!locked) return; heartbeat = setInterval(async () => { try { if (!await renewRecoveryLock(redis, lockKey, lockToken, lockTtlMs)) { lost = true; logger.warn?.('Google Post recovery lock renewal failed', { code: 'recovery_lock_lost' }); } } catch (error) { lost = true; logger.warn?.('Google Post recovery lock renewal failed', { errorName: error?.name, code: error?.code ?? 'recovery_lock_renewal_failed' }); } }, Math.max(1000, Math.floor(lockTtlMs / 3))); heartbeat.unref?.(); await recover({ lockLost: () => lost }); } catch (error) { logger.warn?.('Google Post recovery scheduler failed', { errorName: error?.name, code: error?.code ?? 'recovery_scheduler_failed' }); } finally { if (heartbeat) clearInterval(heartbeat); if (locked) await releaseRecoveryLock(redis, lockKey, lockToken).catch(() => {}); running = false; } };
  const timer = setInterval(tick, intervalMs); timer.unref?.(); return { stop: () => clearInterval(timer), runNow: tick };
}

export async function reconstructGooglePostJob({ operation, queue, jobName = 'GOOGLE_POST_PUBLICATION' }) {
  if (!operation || operation.operationType !== 'CREATE' || !queue?.add || !['QUEUED', 'SCHEDULED'].includes(operation.status) || !operation._id || !Number.isInteger(Number(operation.version)) || Number(operation.version) < 1) return null;
  const version = Number(operation.version);
  const jobId = `google-post-${operation._id}-${version}`;
  const existing = await queue.getJob?.(jobId);
  if (existing) {
    const state = await existing.getState?.().catch?.(() => null);
    if (!state || ['waiting', 'delayed', 'active', 'paused'].includes(state)) return existing;
    if (state === 'completed') return { ...existing, state };
    await existing.remove?.();
  }
  return queue.add(jobName, { operationId: String(operation._id), workspace: String(operation.workspace), operationVersion: version, version }, { jobId, delay: Math.max(0, new Date(operation.scheduledAt).getTime() - Date.now()), attempts: 1 });
}

export function isCurrentGooglePostJob(operation, job) { return Boolean(operation && job?.data && String(operation._id) === String(job.data.operationId) && Number(operation.version) === Number(job.data.operationVersion ?? job.data.version) && ['QUEUED', 'SCHEDULED'].includes(operation.status)); }
export async function dispatchWorkspaceRecovery({ workspaces = [], recoverWorkspace, logger = console }) { const results = []; for (const workspace of workspaces) { const workspaceId = typeof workspace === 'string' ? workspace : workspace?.workspaceId || workspace?._id; if (!workspaceId) { results.push({ status: 'SKIPPED', reasonCode: 'workspace_required' }); continue; } try { results.push({ workspace: String(workspaceId), ...(await recoverWorkspace(String(workspaceId))) }); } catch (error) { logger.warn?.('Workspace Google Post recovery failed', { workspace: String(workspaceId), code: error?.code ?? 'workspace_recovery_failed' }); results.push({ workspace: String(workspaceId), status: 'FAILED', reasonCode: error?.code ?? 'workspace_recovery_failed' }); } } return results; }
export async function acquireRecoveryLock(redis, key, token, ttlMs = 120_000) { if (!redis?.set) return false; const result = await redis.set(key, token, 'PX', ttlMs, 'NX'); return result === 'OK'; }
export async function renewRecoveryLock(redis, key, token, ttlMs = 120_000) { if (!redis?.eval) return false; return Number(await redis.eval("if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('pexpire',KEYS[1],ARGV[2]) else return 0 end", 1, key, token, String(ttlMs))) === 1; }
export async function releaseRecoveryLock(redis, key, token) { if (!redis?.eval) return false; return Number(await redis.eval("if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('del',KEYS[1]) else return 0 end", 1, key, token)) === 1; }
