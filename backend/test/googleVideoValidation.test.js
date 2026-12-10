import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { inspectVideo } from '../services/googleVideoValidation.js';

function child() {
  const process = new EventEmitter();
  process.stdout = new EventEmitter();
  process.stderr = new EventEmitter();
  process.stdin = new EventEmitter();
  process.stdin.end = () => {};
  process.stdin.pipe = () => {};
  process.kill = () => {};
  return process;
}

test('video inspection rejects a probe spawn failure', async () => {
  const probe = child();
  const promise = inspectVideo(Buffer.from('video'), 'probe', 100, () => probe);
  probe.emit('error', Object.assign(new Error('probe unavailable'), { code: 'ENOENT' }));
  await assert.rejects(promise, /probe unavailable/);
});

test('video inspection kills and rejects a probe that exceeds its timeout', async () => {
  const probe = child(); let killed = false;
  probe.kill = () => { killed = true; };
  const promise = inspectVideo(Buffer.from('video'), 'probe', 5, () => probe);
  await assert.rejects(promise, /timed out/);
  assert.equal(killed, true);
});

test('video inspection rejects a nonzero probe exit without exposing arbitrary output', async () => {
  const probe = child();
  const promise = inspectVideo(Buffer.from('video'), 'probe', 100, () => probe);
  probe.stderr.emit('data', Buffer.from('invalid media'));
  probe.emit('close', 1);
  await assert.rejects(promise, /invalid media/);
});

test('video inspection handles ffprobe closing stdin without an unhandled EPIPE', async () => {
  const probe = child();
  const promise = inspectVideo(Buffer.from('video'), 'probe', 100, () => probe, undefined, { warn() {}, info() {} });
  assert.doesNotThrow(() => probe.stdin.emit('error', Object.assign(new Error('closed'), { code: 'EPIPE' })));
  await assert.rejects(promise, /input stream closed/);
});
