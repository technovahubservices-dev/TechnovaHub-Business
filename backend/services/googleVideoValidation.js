import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import ffprobe from 'ffprobe-static';

const DEFAULT_TIMEOUT_MS = 15_000;

export function inspectVideo(input, probePath = ffprobe.path, timeoutMs = DEFAULT_TIMEOUT_MS, spawnImpl = spawn, readStreamImpl = createReadStream) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(probePath, ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height,duration', '-of', 'json', '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = []; let error = ''; let settled = false;
    const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); fn(value); };
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => { error += chunk.toString(); });
    child.once('error', (cause) => finish(reject, cause));
    child.once('close', (code) => {
      if (code !== 0) return finish(reject, new Error(error || 'Video inspection failed.'));
      try {
        const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const stream = (data.streams || []).find((item) => item.codec_type === 'video');
        const duration = Number(stream?.duration ?? data.format?.duration);
        if (!stream || !Number.isFinite(duration) || duration <= 0 || duration > 30 || !Number.isFinite(Number(stream.height)) || Number(stream.height) < 720) return finish(reject, new Error('Video must be 30 seconds or shorter and at least 720p.'));
        finish(resolve, { duration, width: Number(stream.width), height: Number(stream.height) });
      } catch { finish(reject, new Error('Video inspection returned invalid metadata.')); }
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(reject, new Error('Video inspection timed out.'));
    }, timeoutMs);
    if (typeof input === 'string') {
      const source = readStreamImpl(input);
      source.once('error', (cause) => { child.kill('SIGKILL'); finish(reject, cause); });
      source.pipe(child.stdin);
    } else child.stdin.end(input);
  });
}
