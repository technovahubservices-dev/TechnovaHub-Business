import assert from 'node:assert/strict';
import test from 'node:test';
import { executeSeoAudit, safeSeoAuditFailure, seoAuditExecutionTimeoutMs, seoAuditLeaseMs } from '../services/seoAuditJobService.js';
import { recoverStaleSeoAudits } from '../services/seoAuditRecoveryService.js';

const workspace = 'workspace-1';
const otherWorkspace = 'workspace-2';
const crawl = () => ({
  startUrl: 'https://example.com/',
  robotsStatus: 'CHECKED',
  sitemapStatus: 'MISSING',
  httpsStatus: 'AVAILABLE',
  brokenLinks: [],
  pages: [{ url: new URL('https://example.com/'), status: 200, contentType: 'text/html', text: '<title>Home</title><h1>Home</h1>', depth: 0 }],
});
const chain = (value) => ({ select() { return this; }, lean: async () => value });

function auditState(overrides = {}) {
  return { _id: 'audit-1', workspace, url: 'https://example.com/', status: 'QUEUED', executionAttempt: 0, cancelRequested: false, limits: {}, ...overrides };
}

function fakeModel(state, { failTerminal = false } = {}) {
  let findOneAndUpdateCalls = 0;
  const apply = (update) => {
    Object.assign(state, update.$set || {});
    for (const key of Object.keys(update.$unset || {})) delete state[key];
    if (update.$inc) for (const [key, value] of Object.entries(update.$inc)) state[key] = (Number(state[key]) || 0) + value;
  };
  const claimable = (filter) => {
    if (String(filter.workspace) !== String(state.workspace)) return false;
    if (state.cancelRequested) return false;
    const stale = state.status === 'RUNNING' && (!state.leaseUntil || state.leaseUntil <= new Date());
    return state.status === 'QUEUED' || stale;
  };
  return {
    calls: () => findOneAndUpdateCalls,
    findOne: () => chain({ ...state }),
    findOneAndUpdate: (filter, update) => {
      findOneAndUpdateCalls += 1;
      if (update.$inc?.executionAttempt && !claimable(filter)) return chain(null);
      if (update.$inc?.executionAttempt) {
        apply(update);
        return chain({ ...state });
      }
      if (failTerminal && update.$set?.status === 'FAILED') throw new Error('Mongo write unavailable');
      if (filter.workspace && String(filter.workspace) !== String(state.workspace)) return chain(null);
      apply(update);
      return chain({ ...state });
    },
    updateOne: async (_filter, update) => { apply(update); return { matchedCount: 1, modifiedCount: 1 }; },
  };
}

test('execution timeout is bounded and configuration keeps the lease longer than the timeout', () => {
  assert.equal(seoAuditExecutionTimeoutMs('1'), 5_000);
  assert.equal(seoAuditExecutionTimeoutMs('99999999'), 900_000);
  assert.ok(seoAuditLeaseMs() >= seoAuditExecutionTimeoutMs() + 30_000);
});

test('concurrent claims allow only one worker to execute the same audit', async () => {
  const state = auditState();
  const model = fakeModel(state);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let crawls = 0;
  const run = (id) => executeSeoAudit({ auditId: id, workspace, model, crawler: async () => { crawls += 1; await gate; return crawl(); }, performanceMeasurer: async () => ({ status: 'UNAVAILABLE' }) });
  const first = run('audit-1');
  await new Promise((resolve) => setImmediate(resolve));
  const second = await run('audit-1');
  assert.equal(second.status, 'SKIPPED');
  release();
  const completed = await first;
  assert.equal(completed.status, 'COMPLETED');
  assert.equal(crawls, 1);
});

test('an expired lease is safely reclaimable by a BullMQ retry and remains workspace scoped', async () => {
  const old = new Date(Date.now() - 600_000);
  const state = auditState({ status: 'RUNNING', leaseId: 'old-worker', leaseUntil: old, startedAt: old, executionAttempt: 1 });
  const model = fakeModel(state);
  const result = await executeSeoAudit({ auditId: 'audit-1', workspace, model, crawler: async () => crawl(), performanceMeasurer: async () => ({ status: 'UNAVAILABLE' }) });
  assert.equal(result.status, 'COMPLETED');
  assert.equal(state.status, 'COMPLETED');
  assert.equal(model.calls() >= 2, true);

  const isolated = fakeModel(auditState({ workspace: otherWorkspace, status: 'RUNNING', leaseUntil: old, startedAt: old }));
  const denied = await executeSeoAudit({ auditId: 'audit-1', workspace, model: isolated, crawler: async () => { throw new Error('must not crawl'); } });
  assert.equal(denied.status, 'SKIPPED');
});

test('a hung crawler becomes FAILED with a sanitized timeout error', async () => {
  const state = auditState();
  const model = fakeModel(state);
  let aborted = false;
  const result = await executeSeoAudit({ auditId: 'audit-1', workspace, model, executionTimeoutMs: 25, crawler: async (_url, { signal }) => new Promise(() => { signal.addEventListener('abort', () => { aborted = true; }); }), performanceMeasurer: async () => ({ status: 'UNAVAILABLE' }) });
  assert.equal(result.status, 'FAILED');
  assert.equal(result.reasonCode, 'seo_audit_execution_timeout');
  assert.equal(state.status, 'FAILED');
  assert.equal(state.errorCode, 'seo_audit_execution_timeout');
  assert.equal(aborted, true);
  assert.doesNotMatch(safeSeoAuditFailure(new Error('token=private-value https://secret.example/')), /private-value|secret\.example/);
});

test('terminal MongoDB persistence failures are surfaced for BullMQ recovery', async () => {
  const state = auditState();
  const model = fakeModel(state, { failTerminal: true });
  await assert.rejects(() => executeSeoAudit({ auditId: 'audit-1', workspace, attempt: 1, model, crawler: async () => { throw Object.assign(new Error('bad gateway'), { status: 502 }); }, performanceMeasurer: async () => ({ status: 'UNAVAILABLE' }) }), (error) => error.code === 'seo_audit_terminal_persistence_failed');
  assert.equal(state.status, 'RUNNING');
});

test('stale recovery requeues expired work and never marks it completed', async () => {
  const old = new Date(Date.now() - 600_000);
  const state = auditState({ status: 'RUNNING', leaseId: 'dead-worker', leaseUntil: old, startedAt: old, executionAttempt: 1 });
  const model = {
    find: () => ({ sort() { return this; }, limit() { return this; }, lean: async () => [{ ...state }] }),
    findOneAndUpdate: (filter, update) => {
      assert.equal(filter.status, 'RUNNING');
      Object.assign(state, update.$set || {});
      for (const key of Object.keys(update.$unset || {})) delete state[key];
      return chain({ ...state });
    },
    updateOne: async (_filter, update) => { Object.assign(state, update.$set || {}); return { modifiedCount: 1 }; },
  };
  const queue = { add: async (_name, data, options) => ({ id: options.jobId, data }), getJob: async () => null };
  const result = await recoverStaleSeoAudits({ model, queue, now: new Date(), staleAfterMs: 100, enqueue: async (input, options) => queue.add('SEO_AUDIT', input, { jobId: `${input.auditId}:${options.replaceTerminal}` }) });
  assert.equal(result.requeued, 1);
  assert.equal(state.status, 'QUEUED');
  assert.notEqual(state.status, 'COMPLETED');
});

test('stale recovery fails exhausted attempts instead of completing them', async () => {
  const old = new Date(Date.now() - 600_000);
  const state = auditState({ status: 'RUNNING', leaseUntil: old, startedAt: old, executionAttempt: 3 });
  const model = {
    find: () => ({ sort() { return this; }, limit() { return this; }, lean: async () => [{ ...state }] }),
    findOneAndUpdate: (_filter, update) => { Object.assign(state, update.$set || {}); return chain({ ...state }); },
  };
  const result = await recoverStaleSeoAudits({ model, queue: {}, maxExecutionAttempts: 3, staleAfterMs: 100 });
  assert.equal(result.failed, 1);
  assert.equal(state.status, 'FAILED');
  assert.equal(state.errorCode, 'seo_audit_attempts_exhausted');
});

test('recovery retries a queue outage without losing the audit or marking it completed', async () => {
  const old = new Date(Date.now() - 600_000);
  const state = auditState({ status: 'RUNNING', leaseUntil: old, startedAt: old, executionAttempt: 1 });
  const model = {
    find: () => ({ sort() { return this; }, limit() { return this; }, lean: async () => [{ ...state }] }),
    findOneAndUpdate: (_filter, update) => { Object.assign(state, update.$set || {}); for (const key of Object.keys(update.$unset || {})) delete state[key]; return chain({ ...state }); },
    updateOne: async (_filter, update) => { Object.assign(state, update.$set || {}); return { matchedCount: 1 }; },
  };
  let available = false;
  const enqueue = async () => { if (!available) throw Object.assign(new Error('Redis unavailable'), { code: 'redis_unavailable' }); return { id: 'recovered-job' }; };
  const queue = {};
  const first = await recoverStaleSeoAudits({ model, queue, enqueue, now: new Date(), staleAfterMs: 100 });
  assert.equal(first.enqueueFailures, 1);
  assert.equal(state.status, 'QUEUED');
  assert.equal(state.errorCode, 'seo_audit_recovery_enqueue_failed');
  assert.notEqual(state.status, 'COMPLETED');
  available = true;
  const second = await recoverStaleSeoAudits({ model, queue, enqueue, now: new Date(), staleAfterMs: 100 });
  assert.equal(second.requeued, 1);
  assert.equal(state.status, 'QUEUED');
});
