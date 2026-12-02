import test from 'node:test';
import assert from 'node:assert/strict';
import { redisOptions } from '../services/jobQueue.js';

const redisUrl = process.env.REVIEW_AUTOMATION_TEST_REDIS_URL;

test('Redis/BullMQ integration environment is configured', { skip: !redisUrl ? 'Configure a local REVIEW_AUTOMATION_TEST_REDIS_URL for Redis integration tests.' : false }, async () => {
  assert.match(redisUrl, /^redis:\/\/127\.0\.0\.1:\d+(?:\/\d+)?$/);
  const options = redisOptions(redisUrl);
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
