import { spawn } from 'node:child_process';
import ffprobe from 'ffprobe-static';

export function inspectVideo(buffer, probePath = ffprobe.path) {
  return new Promise((resolve, reject) => {
    const child = spawn(probePath, ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height,duration', '-of', 'json', '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = []; let error = '';
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => { error += chunk.toString(); });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code !== 0) return reject(new Error(error || 'Video inspection failed.'));
      try {
        const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const stream = (data.streams || []).find((item) => item.codec_type === 'video');
        const duration = Number(stream?.duration ?? data.format?.duration);
        if (!stream || !Number.isFinite(duration) || duration <= 0 || duration > 30 || !Number.isFinite(Number(stream.height)) || Number(stream.height) < 720) return reject(new Error('Video must be 30 seconds or shorter and at least 720p.'));
        resolve({ duration, width: Number(stream.width), height: Number(stream.height) });
      } catch { reject(new Error('Video inspection returned invalid metadata.')); }
    });
    child.stdin.end(buffer);
  });
}
