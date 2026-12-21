import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createCombinedSupervisor, runCombinedProcesses } from '../scripts/combinedRunner.js';

test('combined runner exports a guarded single-start entry point', () => {
  assert.equal(typeof runCombinedProcesses, 'function');
});

test('a worker exit keeps the API child alive and schedules one backoff restart', () => {
  const children = [];
  const timers = [];
  const warnings = [];
  const processRef = { execPath: 'node', env: {}, cwd: () => 'backend', exitCode: undefined };
  const supervisor = createCombinedSupervisor({
    processRef,
    logger: { info() {}, error() {}, warn: (message, details) => warnings.push({ message, details }) },
    spawnProcess: (_executable, args) => {
      const child = new EventEmitter();
      child.args = args;
      child.killed = false;
      child.exitCode = null;
      child.kill = () => { child.killed = true; };
      children.push(child);
      return child;
    },
    setTimer: (callback, delay) => {
      const timer = { callback, delay, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => { timer.cleared = true; },
    apiArgs: ['server.js'],
    workerArgs: ['worker.js'],
  });

  supervisor.startAll();
  assert.equal(children.length, 2);
  children[1].emit('exit', 1, null);

  assert.equal(supervisor.children.has('api'), true);
  assert.equal(supervisor.children.has('worker'), false);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 5_000);
  assert.match(warnings[0].message, /API remains available/);

  timers[0].callback();
  assert.equal(children.length, 3);
  assert.deepEqual(children[2].args, ['worker.js']);
});
