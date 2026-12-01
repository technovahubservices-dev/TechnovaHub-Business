import { getJobQueue } from './jobQueue.js';

export const pollingEnabled = (env = process.env) => env.REVIEW_POLLING_ENABLED === 'true';
export const pollingIntervalMs = (env = process.env) => {
  const value = Number(env.REVIEW_POLLING_INTERVAL_MS ?? 15 * 60_000);
  return Number.isFinite(value) && value >= 60_000 ? value : 15 * 60_000;
};

// Uses BullMQ's durable scheduler; no in-process interval is created.
export async function configureReviewPolling() {
  if (!pollingEnabled()) return null;
  const queue = await getJobQueue();
  if (!queue?.upsertJobScheduler) return null;
  return queue.upsertJobScheduler('review-polling', { every: pollingIntervalMs() }, {
    name: 'REVIEW_POLLING',
    data: { source: 'scheduler' },
    opts: { removeOnComplete: 100, removeOnFail: 100 },
  });
}
