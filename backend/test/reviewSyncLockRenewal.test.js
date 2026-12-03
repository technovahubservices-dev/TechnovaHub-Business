import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import ReviewSyncLock from '../models/ReviewSyncLock.js';
import { acquireLock, renewLock } from '../services/reviewSyncLockService.js';

test('review sync lock renewal extends only the current owner lease', async (t) => {
  const row = { expiresAt: new Date(Date.now() + 1000) };
  const original = ReviewSyncLock.findOneAndUpdate;
  t.after(() => { ReviewSyncLock.findOneAndUpdate = original; });
  ReviewSyncLock.findOneAndUpdate = (filter, update) => ({ lean: async () => {
    if (filter.owner !== 'owner') return null;
    row.expiresAt = update.$set.expiresAt;
    return row;
  } });
  const target = { workspace: new mongoose.Types.ObjectId(), googleConnection: new mongoose.Types.ObjectId(), accountId: 'a', locationId: 'l' };
  assert.equal(await renewLock({ ...target, owner: 'wrong' }), false);
  assert.equal(await renewLock({ ...target, owner: 'owner', ttlMs: 60000 }), true);
  assert.ok(row.expiresAt > new Date(Date.now() + 50000));
});
