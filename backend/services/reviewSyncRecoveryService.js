import ReviewSyncHistory from '../models/ReviewSyncHistory.js';
import ReviewSyncLock from '../models/ReviewSyncLock.js';
export async function recoverStaleSyncHistory(maxAgeMs = 15 * 60 * 1000) {
  const cutoff = new Date(Date.now() - maxAgeMs); const running = await ReviewSyncHistory.find({ status: 'RUNNING', startedAt: { $lt: cutoff } }).lean(); let recovered = 0;
  for (const item of running) { const lock = await ReviewSyncLock.findOne({ workspace: item.workspace, googleConnection: item.googleConnection, accountId: item.accountId, locationId: item.locationId, expiresAt: { $gt: new Date() } }).lean(); if (!lock) { const result = await ReviewSyncHistory.updateOne({ _id: item._id, status: 'RUNNING' }, { $set: { status: 'FAILED', completedAt: new Date(), errorCode: 'stale_sync_recovered' } }); recovered += result.modifiedCount ?? 0; } }
  return recovered;
}
