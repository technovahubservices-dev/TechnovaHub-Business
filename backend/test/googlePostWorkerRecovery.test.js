import assert from 'node:assert/strict';
import test from 'node:test';
import { createGooglePostRecoveryRunner } from '../worker.js';

test('worker recovery runner paginates with an invocation-local cursor', async () => {
  const pages = [];
  const runner = createGooglePostRecoveryRunner({
    googleConnection: {},
    discover: async ({ afterId }) => {
      pages.push(afterId);
      return afterId ? { workspaces: ['workspace-2'], hasMore: false } : { workspaces: ['workspace-1'], hasMore: true, nextAfterId: 'cursor-1' };
    },
    dispatch: async ({ workspaces }) => ({ workspaces }),
  });
  assert.deepEqual(await runner(), { workspaces: ['workspace-1', 'workspace-2'] });
  assert.deepEqual(pages, [undefined, 'cursor-1']);
});

test('worker recovery runner resets its cursor after an error and isolates concurrent runs', async () => {
  const calls = [];
  let failOnce = true;
  const runner = createGooglePostRecoveryRunner({
    googleConnection: {},
    discover: async ({ afterId }) => {
      calls.push(afterId);
      if (failOnce) { failOnce = false; throw new Error('temporary discovery failure'); }
      return { workspaces: ['workspace-ok'], hasMore: false };
    },
    dispatch: async ({ workspaces }) => ({ workspaces }),
  });
  await runner();
  const [first, second] = await Promise.all([runner(), runner()]);
  assert.deepEqual(first.workspaces, ['workspace-ok']);
  assert.deepEqual(second.workspaces, ['workspace-ok']);
  assert.deepEqual(calls, [undefined, undefined, undefined]);
});
