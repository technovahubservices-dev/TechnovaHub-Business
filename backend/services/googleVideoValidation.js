import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import ffprobe from 'ffprobe-static';

const DEFAULT_TIMEOUT_MS = 15_000;

export function inspectVideo(input, probePath = ffprobe.path, timeoutMs = DEFAULT_TIMEOUT_MS, spawnImpl = spawn, readStreamImpl = createReadStream, logger = console) {
  return new Promise((resolve, reject) => {
    let timer; let source;
    const child = spawnImpl(probePath, ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height,duration', '-of', 'json', '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = []; let error = ''; let settled = false;
    const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); source?.destroy?.(); if (child.exitCode === null && !child.killed) child.kill?.('SIGKILL'); fn(value); };
    const streamError = (stream, streamName, cause) => {
      const code = cause?.code;
      logger.warn?.('Google video validation stream failed', { stream: streamName, code: code ?? 'stream_error', errorName: cause?.name });
      finish(reject, Object.assign(new Error(code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED' ? 'Video inspection input stream closed.' : 'Video inspection stream failed.'), { code: code ?? 'video_validation_stream_error', cause }));
      stream?.destroy?.();
    };
    logger.info?.('Google video validation ffprobe spawned', { timeoutMs });
    child.stdin.once('error', (cause) => streamError(child.stdin, 'stdin', cause));
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => { error += chunk.toString(); });
    child.stdout.once('error', (cause) => streamError(child.stdout, 'stdout', cause));
    child.stderr.once('error', (cause) => streamError(child.stderr, 'stderr', cause));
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
    timer = setTimeout(() => {
      logger.warn?.('Google video validation ffprobe timed out', { timeoutMs });
      child.kill('SIGKILL');
      finish(reject, new Error('Video inspection timed out.'));
    }, timeoutMs);
    if (typeof input === 'string') {
      source = readStreamImpl(input);
      source.once('error', (cause) => streamError(source, 'file', cause));
      source.pipe(child.stdin);
    } else child.stdin.end(input);
  });
}
