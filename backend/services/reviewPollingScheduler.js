import { getJobQueue } from './jobQueue.js';

export const pollingEnabled = (env = process.env) => env.REVIEW_POLLING_ENABLED === 'true';
export const pollingIntervalMs = (env = process.env) => {
  const value = Number(env.REVIEW_POLLING_INTERVAL_MS ?? 15 * 60_000);
  return Number.isFinite(value) && value >= 30_000 ? value : 15 * 60_000;
};

// Uses BullMQ's durable scheduler; no in-process interval is created.
export async function configureReviewPolling({ queue: suppliedQueue, env = process.env } = {}) {
  const enabled = pollingEnabled(env);
  const interval = pollingIntervalMs(env);
  console.info('Review polling scheduler initialization', { enabled, intervalMs: interval });
  if (!enabled) return null;
  const queue = suppliedQueue ?? await getJobQueue();
  if (!queue?.upsertJobScheduler) { console.warn('Review polling scheduler unavailable', { code: 'scheduler_not_supported' }); return null; }
  const scheduler = await queue.upsertJobScheduler('review-polling', { every: interval }, {
    name: 'REVIEW_POLLING',
    data: { source: 'scheduler' },
    opts: { removeOnComplete: 100, removeOnFail: 100 },
  });
  console.info('Review polling scheduler registered', { schedulerId: 'review-polling', intervalMs: interval });
  return scheduler;
}
