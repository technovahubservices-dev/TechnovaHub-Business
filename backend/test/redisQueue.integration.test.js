import test from 'node:test';
import assert from 'node:assert/strict';
import { redisOptions } from '../services/jobQueue.js';

const redisAvailable = Boolean(process.env.REDIS_URL);

test('Redis/BullMQ integration environment is configured', { skip: !redisAvailable ? 'REDIS_URL is not configured; dedicated Redis integration tests were not run.' : false }, async () => {
  const options = redisOptions();
  assert.ok(options?.host);
  assert.ok(options?.port);
  const { Queue } = await import('bullmq');
  const queue = new Queue(process.env.JOB_QUEUE_NAME ?? 'technovahub-actions', { connection: options });
  try {
    await queue.waitUntilReady();
    const payload = { scheduledActionId: 'integration-test', workspace: 'isolated-workspace', resourceType: 'test', resourceId: 'test-resource' };
    assert.equal(Object.values(payload).some((value) => String(value).includes('token')), false);
  } finally { await queue.close(); }
});
