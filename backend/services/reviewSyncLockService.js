import crypto from 'node:crypto';
import ReviewSyncLock from '../models/ReviewSyncLock.js';

export class ReviewSyncLockError extends Error { constructor(code, message, status = 409) { super(message); this.code = code; this.status = status; } }
export async function acquireLock({ workspace, googleConnection, accountId, locationId, ttlMs = 10 * 60 * 1000 }) {
  const owner = crypto.randomUUID(); const expiresAt = new Date(Date.now() + ttlMs);
  const key = { workspace, googleConnection, accountId, locationId };
  try { const lock = await ReviewSyncLock.create({ ...key, owner, expiresAt }); return { lock, owner }; }
  catch (error) {
    if (error?.code !== 11000) throw error;
    const reclaimed = await ReviewSyncLock.findOneAndUpdate({ ...key, expiresAt: { $lte: new Date() } }, { $set: { owner, expiresAt } }, { returnDocument: 'after' }).lean();
    if (reclaimed) return { lock: reclaimed, owner };
    throw new ReviewSyncLockError('sync_in_progress', 'Review synchronization is already running.');
  }
}
export async function releaseLock({ workspace, googleConnection, accountId, locationId, owner }) {
  if (!owner) throw new ReviewSyncLockError('lock_owner_required', 'A lock owner token is required.', 400);
  const result = await ReviewSyncLock.deleteOne({ workspace, googleConnection, accountId, locationId, owner });
  return result.deletedCount === 1;
}
export async function renewLock({ workspace, googleConnection, accountId, locationId, owner, ttlMs = 10 * 60 * 1000 }) {
  if (!owner) throw new ReviewSyncLockError('lock_owner_required', 'A lock owner token is required.', 400);
  const result = await ReviewSyncLock.findOneAndUpdate({ workspace, googleConnection, accountId, locationId, owner, expiresAt: { $gt: new Date() } }, { $set: { expiresAt: new Date(Date.now() + ttlMs) } }, { returnDocument: 'after' }).lean();
  return Boolean(result);
}
export async function recoverExpiredLock(target) {
  const result = await ReviewSyncLock.deleteOne({ ...target, expiresAt: { $lte: new Date() } });
  return result.deletedCount === 1;
}
