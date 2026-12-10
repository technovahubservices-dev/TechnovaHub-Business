import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { inspectVideo } from '../services/googleVideoValidation.js';

function child() {
  const process = new EventEmitter();
  process.stdout = new EventEmitter();
  process.stderr = new EventEmitter();
  process.kill = () => {};
  return process;
}

test('video inspection rejects a probe spawn failure', async () => {
  const probe = child();
  const promise = inspectVideo('C:/tmp/video.mp4', 'probe', 100, () => probe);
  probe.emit('error', Object.assign(new Error('probe unavailable'), { code: 'ENOENT' }));
  await assert.rejects(promise, /probe unavailable/);
});

test('video inspection kills and rejects a probe that exceeds its timeout', async () => {
  const probe = child(); let killed = false;
  probe.kill = () => { killed = true; };
  const promise = inspectVideo('C:/tmp/video.mp4', 'probe', 5, () => probe);
  await assert.rejects(promise, /timed out/);
  assert.equal(killed, true);
});

test('video inspection rejects a nonzero probe exit without exposing arbitrary output', async () => {
  const probe = child();
  const promise = inspectVideo('C:/tmp/video.mp4', 'probe', 100, () => probe);
  probe.stderr.emit('data', Buffer.from('invalid media'));
  probe.emit('close', 1);
  await assert.rejects(promise, /invalid media/);
});

test('video inspection passes the temporary file path and does not create an stdin pipe', async () => {
  const probe = child();
  let args; let options;
  const promise = inspectVideo('C:/tmp/video.mp4', 'probe', 100, (_path, receivedArgs, receivedOptions) => { args = receivedArgs; options = receivedOptions; return probe; }, { warn() {}, info() {} });
  probe.stdout.emit('data', Buffer.from(JSON.stringify({ streams: [{ codec_type: 'video', duration: '12', width: 1280, height: 720 }] })));
  probe.emit('close', 0);
  await assert.doesNotReject(promise);
  assert.equal(args.at(-1), 'C:/tmp/video.mp4');
  assert.equal(options.stdio[0], 'ignore');
  assert.equal(args.includes('-'), false);
});

test('video inspection rejects valid-path metadata that violates video limits', async () => {
  const probe = child();
  const promise = inspectVideo('C:/tmp/video.mp4', 'probe', 100, () => probe);
  probe.stdout.emit('data', Buffer.from(JSON.stringify({ streams: [{ codec_type: 'video', duration: '31', width: 1280, height: 720 }] })));
  probe.emit('close', 0);
  await assert.rejects(promise, /30 seconds/);
});
