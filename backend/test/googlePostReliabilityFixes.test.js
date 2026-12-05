import assert from 'node:assert/strict';
import test from 'node:test';
import { reconstructGooglePostJob, discoverEligibleGooglePostWorkspaces, recoverStaleGooglePostOperations } from '../services/googlePostRecoveryService.js';

test('recovery removes failed deterministic jobs and reconstructs the current operation version', async () => {
  const removed = [];
  const added = [];
  const queue = {
    getJob: async () => ({ getState: async () => 'failed', remove: async () => removed.push(true) }),
    add: async (...args) => { added.push(args); return { id: args[2].jobId }; },
  };
  const result = await reconstructGooglePostJob({ operation: { _id: 'op-1', workspace: 'ws-1', operationType: 'CREATE', version: 3, status: 'QUEUED', scheduledAt: new Date(Date.now() + 5000) }, queue });
  assert.equal(removed.length, 1);
  assert.equal(result.id, 'google-post-op-1-3');
  assert.equal(added[0][1].operationVersion, 3);
});

test('recovery preserves active delayed jobs and does not recreate completed jobs', async () => {
  const active = { getState: async () => 'delayed', id: 'existing' };
  const completed = { getState: async () => 'completed', id: 'completed' };
  const queue = { getJob: async (id) => id.includes('active') ? active : completed, add: async () => { throw new Error('must not add'); } };
  const current = { _id: 'active', workspace: 'ws', operationType: 'CREATE', version: 1, status: 'QUEUED', scheduledAt: new Date(Date.now() + 1000) };
  const done = { _id: 'completed', workspace: 'ws', operationType: 'CREATE', version: 1, status: 'QUEUED', scheduledAt: new Date(Date.now() + 1000) };
  assert.equal((await reconstructGooglePostJob({ operation: current, queue })).id, 'existing');
  const completedResult = await reconstructGooglePostJob({ operation: done, queue });
  assert.equal(completedResult.state, 'completed');
});

test('recovery excludes MANUAL_CREATE operations before reconstruction', async () => {
  let queuedFilter;
  let added = 0;
  const operationModel = {
    find: (filter) => ({ sort: () => ({ limit: () => ({ lean: async () => { if (filter.$or) return []; queuedFilter = filter; return [{ _id: 'manual', workspace: 'ws', operationType: 'MANUAL_CREATE', version: 1, status: 'QUEUED', scheduledAt: new Date(Date.now() + 1000) }]; } }) }) }),
    updateOne: async () => {},
  };
  await recoverStaleGooglePostOperations({ workspaceId: 'ws', queue: { add: async () => { added += 1; } }, operationModel });
  assert.equal(queuedFilter.operationType, 'CREATE');
  assert.equal(added, 0);
});

test('eligible recovery discovery requires accepted consent and no revocation', async () => {
  let captured;
  const settingsModel = { find: (filter) => { captured = filter; return { sort: () => ({ limit: () => ({ lean: async () => [] }) }) }; } };
  await discoverEligibleGooglePostWorkspaces({ settingsModel });
  assert.ok(captured.consentAcceptedAt.$lte instanceof Date);
  assert.deepEqual(captured.$or, [{ consentRevokedAt: null }, { consentRevokedAt: { $exists: false } }]);
});

test('recovery discovery reports page query failures without silently treating the page as complete', async () => {
  const failure = Object.assign(new Error('database unavailable'), { code: 'DB_DOWN' });
  const result = await discoverEligibleGooglePostWorkspaces({ settingsModel: { find: () => { throw failure; } }, afterId: 'cursor-1' });
  assert.deepEqual(result.workspaces, []);
  assert.equal(result.hasMore, true);
  assert.equal(result.nextAfterId, 'cursor-1');
  assert.equal(result.error.code, 'DB_DOWN');
});
