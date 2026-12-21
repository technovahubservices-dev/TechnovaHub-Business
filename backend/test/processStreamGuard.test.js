import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { installProcessStreamGuards, processRuntimeDiagnostics } from '../services/processStreamGuard.js';

function stream() {
  const value = new EventEmitter();
  value.writes = 0;
  value.write = () => { value.writes += 1; return true; };
  return value;
}

test('EPIPE on a process output stream is handled and later writes are suppressed', () => {
  const stdout = stream();
  const cleanup = installProcessStreamGuards({ stdout, stderr: null });
  assert.doesNotThrow(() => stdout.emit('error', Object.assign(new Error('closed log pipe'), { code: 'EPIPE' })));
  stdout.write('after-close');
  assert.equal(stdout.writes, 0);
  cleanup();
});

test('destroyed output streams are handled without recursive logging', () => {
  const stderr = stream();
  const cleanup = installProcessStreamGuards({ stdout: null, stderr });
  assert.doesNotThrow(() => stderr.emit('error', Object.assign(new Error('destroyed'), { code: 'ERR_STREAM_DESTROYED' })));
  stderr.write('after-close');
  assert.equal(stderr.writes, 0);
  cleanup();
});

test('fatal diagnostics preserve the original uncaught error before process exit', () => {
  const result = spawnSync(process.execPath, ['--import', './scripts/processStreamPreload.js', '-e', "setImmediate(() => { throw Object.assign(new Error('fatal fixture'), { code: 'FIXTURE' }); });"], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(`${result.stdout}${result.stderr}`, /FIXTURE/);
  assert.match(`${result.stdout}${result.stderr}`, /fatal fixture/);
  assert.match(`${result.stdout}${result.stderr}`, /Unhandled process error/);
});

test('runtime diagnostics expose bounded process and cgroup resource fields without secrets', () => {
  const diagnostics = processRuntimeDiagnostics();
  assert.equal(typeof diagnostics.pid, 'number');
  assert.equal(typeof diagnostics.uptimeMs, 'number');
  assert.equal(typeof diagnostics.memory.rssMb, 'number');
  assert.equal(typeof diagnostics.cpu.userMs, 'number');
  assert.doesNotMatch(JSON.stringify(diagnostics), /token|password|secret/i);
});
