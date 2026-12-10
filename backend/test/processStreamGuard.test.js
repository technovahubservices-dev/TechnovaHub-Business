import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { installProcessStreamGuards } from '../services/processStreamGuard.js';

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
