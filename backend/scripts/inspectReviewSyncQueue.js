import dotenv from 'dotenv';
import { Queue } from 'bullmq';
import { redisOptions } from '../services/jobQueue.js';

dotenv.config();

const queueName = process.env.JOB_QUEUE_NAME ?? 'technovahub-actions';
const connection = redisOptions();

if (!connection) {
  console.error(JSON.stringify({ error: 'REDIS_URL is not configured.' }));
  process.exitCode = 1;
} else {
  const queue = new Queue(queueName, { connection });
  try {
    await queue.waitUntilReady();
    const counts = await queue.getJobCounts('waiting', 'active', 'delayed', 'completed', 'failed');
    console.log(JSON.stringify({ queue: queueName, counts }));
  } catch (error) {
    console.error(JSON.stringify({ error: 'Unable to inspect BullMQ queue.', name: error?.name, code: error?.code ?? 'queue_inspection_failed' }));
    process.exitCode = 1;
  } finally {
    await queue.close().catch(() => {});
  }
}
