import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import express from 'express';
import mongoose from 'mongoose';
import { UnrecoverableError, Worker } from 'bullmq';
import { signAccessToken } from '../config/jwt.js';
import Business from '../models/Business.js';
import User from '../models/User.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import GoogleReview from '../models/GoogleReview.js';
import ReviewProcessingClaim from '../models/ReviewProcessingClaim.js';
import ReviewReplyDraft from '../models/ReviewReplyDraft.js';
import WorkspaceAISettings from '../models/WorkspaceAISettings.js';
import WorkspaceMembership from '../models/WorkspaceMembership.js';
import createReviewReplyRoutes from '../routes/reviewReplyRoutes.js';
import { closeJobQueue, enqueueReviewProcessing, getJobQueue, jobQueueName, redisOptions } from '../services/jobQueue.js';
import { synchronizeLinkedLocation } from '../services/backgroundReviewSyncService.js';
import { processReviewDraftJob, reviewDraftBackfillState } from '../services/reviewReplyBackfillService.js';
import { createReviewGemini } from '../services/reviewGeminiGate.js';

const redis = process.env.REVIEW_AUTOMATION_TEST_REDIS_URL;
const mongo = process.env.REVIEW_AUTOMATION_TEST_MONGODB_URI;

async function until(read, description) {
  const expires = Date.now() + 12_000;
  while (Date.now() < expires) {
    const result = await read();
    if (result) return result;
    await wait(35);
  }
  assert.fail(`Timed out waiting for ${description}`);
}

test('authenticated API, Redis worker, Gemini quota recovery, Mongo drafts, and recurring sync work together', {
  skip: !(redis && mongo) && 'Configure both local-only REVIEW_AUTOMATION_TEST connection URLs.',
  timeout: 35_000,
}, async (t) => {
  assert.match(redis, /^redis:\/\/127\.0\.0\.1:\d+(?:\/\d+)?$/);
  assert.match(mongo, /^mongodb:\/\/127\.0\.0\.1:\d+\/?$/);
  const name = `review-automation-test-${randomUUID()}`;
  process.env.REDIS_URL = redis;
  process.env.JOB_QUEUE_NAME = name;
  await mongoose.connect(mongo, { dbName: name, bufferCommands: false });
  const objectId = () => new mongoose.Types.ObjectId();
  const workspace = objectId();
  const connectionId = objectId();
  const userId = objectId();
  const scope = { workspace: String(workspace), connectionId: String(connectionId), accountId: 'account', locationId: 'location' };
  const fields = { workspace, googleConnection: connectionId, accountId: scope.accountId, locationId: scope.locationId };
  const parent = 'accounts/account/locations/location';
  const queue = await getJobQueue();
  const errors = [];
  const failures = new Map();
  let worker;
  let server;
  let workerProcess;
  t.after(async () => {
    if (workerProcess && workerProcess.exitCode === null && workerProcess.signalCode === null) {
      const closed = once(workerProcess, 'exit');
      workerProcess.kill();
      await closed;
    }
    await worker?.close();
    await new Promise((resolve) => server ? server.close(resolve) : resolve());
    await queue.obliterate({ force: true }); // Randomized loopback-only test queue.
    await closeJobQueue();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  await Promise.all([ReviewProcessingClaim.init(), ReviewReplyDraft.init()]);
  await Business.create({ _id: workspace, owner: userId, businessName: 'Fixture workspace' });
  await User.collection.insertOne({ _id: userId, activeWorkspace: workspace, isActive: true, role: 'business_owner' });
  await WorkspaceMembership.create({ workspace, user: userId, status: 'active', role: 'business_owner' });
  await GoogleLocationLink.create({ ...fields, accountResource: 'accounts/account', locationResource: parent, linkedBy: userId });
  await WorkspaceAISettings.create({ workspace, syncEnabled: true });
  await GoogleReview.insertMany([
    { ...fields, reviewId: 'rating-only', rating: 5 },
    { ...fields, reviewId: 'text', rating: 4, reviewText: 'Nice place' },
    { ...fields, reviewId: 'replied', rating: 5, reply: { comment: 'Business reply' } },
    ...['generated', 'approved', 'published'].map((reviewId) => ({ ...fields, reviewId, rating: 5 })),
  ]);
  await ReviewReplyDraft.insertMany(['GENERATED', 'APPROVED', 'PUBLISHED'].map((status) => ({
    ...fields, reviewId: status.toLowerCase(), status, generatedReply: `Original ${status}`, createdBy: userId,
  })));

  const jwt = { secret: 'local-test-secret'.repeat(3), expiresIn: 300 };
  const app = express();
  app.use(express.json());
  app.use('/api/review-replies', createReviewReplyRoutes(jwt));
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/review-replies`;
  const authorization = `Bearer ${signAccessToken(userId, jwt)}`;
  const post = (path, data) => fetch(`${base}/${path}`, {
    method: 'POST', headers: { Authorization: authorization, 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  const state = () => fetch(`${base}/location?${new URLSearchParams({ ...scope, reviewIds: 'rating-only,text,retry' })}`, {
    headers: { Authorization: authorization },
  }).then((response) => response.json());
  delete process.env.REDIS_URL;
  try { assert.equal((await post('backfill', scope)).status, 503); }
  finally { process.env.REDIS_URL = redis; }
  const first = await post('backfill', scope);
  assert.equal(first.status, 202);
  const { jobId } = await first.json();
  assert.equal((await (await post('backfill', scope)).json()).jobId, jobId);
  assert.equal((await queue.getJob(jobId)).name, 'REVIEW_DRAFT_BACKFILL');
  assert.equal((await state()).backfill.state, 'waiting');
  assert.equal((await state()).generation.find((record) => record.reviewId === 'rating-only').status, 'QUEUED');

  const calls = [];
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (new URL(url).hostname !== 'generativelanguage.googleapis.com') return realFetch(url, options);
    assert.match(new URL(url).pathname, /test-model:generateContent$/);
    calls.push({ time: Date.now(), body: options.body });
    if (calls.length === 1) return Response.json({ error: { status: 'RESOURCE_EXHAUSTED' } }, {
      status: 429, headers: { 'Retry-After': '2' },
    });
    return Response.json({ candidates: [{ content: { parts: [{ text: '{"content":"Thanks for sharing your experience."}' }] } }] });
  });
  const ai = createReviewGemini({ apiKey: name, model: 'test-model' }, await queue.getBackend().client, { baseDelayMs: 100, maxDelayMs: 500 });
  const providerErrors = [];
  const gatedAi = { generate: (prompt) => ai.generate(prompt).catch((error) => { providerErrors.push(error.message); throw error; }) };
  let failOnce = true;
  worker = new Worker(jobQueueName(), async (job, token) => {
    if (job.data.reviewId === 'retry' && failOnce) {
      failOnce = false;
      throw new UnrecoverableError('test_worker_failure');
    }
    return processReviewDraftJob(job, token, { ai: gatedAi, pause: async () => {} });
  }, { connection: redisOptions(), concurrency: 2 });
  worker.on('error', (error) => errors.push(error));
  worker.on('failed', (job, error) => failures.set(job.id, error));
  await worker.waitUntilReady();

  const cooldown = await until(async () => {
    const current = await state();
    if (failures.has(jobId)) throw failures.get(jobId);
    assert.notEqual(current.backfill.state, 'completed', JSON.stringify({ batch: current.backfill, providerErrors }));
    return current.backfill.state === 'delayed' && current.backfill.progress?.status === 'WAITING' && current;
  }, 'durable Gemini cooldown');
  assert.equal(cooldown.backfill.progress.reasonCode, 'gemini_rate_limited');
  assert.ok(new Date(cooldown.backfill.progress.nextRetryAt).getTime() >= calls[0].time + 1900);
  assert.equal((await post('generate', { ...scope, reviewId: 'text' })).status, 202);
  await wait(400);
  assert.equal(calls.length, 1);
  const completed = await until(async () => {
    const current = await state();
    return current.backfill.state === 'completed' && current;
  }, 'backfill completion');
  assert.equal(completed.backfill.result.remaining, 0);
  assert.equal(await ReviewReplyDraft.countDocuments({ workspace }), 5);
  assert.equal(await ReviewReplyDraft.countDocuments({ workspace, reviewId: 'text' }), 1);
  assert.match(calls.map(({ body }) => body).join(' '), /rating-only review/);
  assert.equal(calls.length, 3);
  assert.ok(calls[1].time - calls[0].time >= 1900);
  for (const status of ['GENERATED', 'APPROVED', 'PUBLISHED']) {
    const draft = await ReviewReplyDraft.findOne({ workspace, reviewId: status.toLowerCase() }).lean();
    assert.equal(draft.status, status);
    assert.equal(draft.generatedReply, `Original ${status}`);
  }

  const sourceReviews = [{ name: `${parent}/reviews/next-sync`, starRating: 'FOUR' }];
  const sync = () => synchronizeLinkedLocation({
    target: { ...scope, userId }, connection: { withAccessToken: async (_id, callback) => callback('fixture-token') },
    reviews: { list: async () => ({ reviews: sourceReviews }) },
  });
  const created = await sync();
  assert.equal(created.createdCount, 1);
  await until(() => ReviewReplyDraft.exists({ workspace, reviewId: 'next-sync', status: 'GENERATED' }), 'suggestion after sync');

  sourceReviews.push({ name: `${parent}/reviews/legacy-failed`, starRating: 'FIVE' });
  await GoogleReview.create({ ...fields, reviewId: 'legacy-failed', rating: 5 });
  await ReviewProcessingClaim.create({
    ...fields, operationKey: `${workspace}:account:location:legacy-failed:v1`, reviewId: 'legacy-failed',
    owner: 'legacy-owner', token: 'legacy-token', status: 'FAILED', lastErrorCode: 'generation_failed',
    claimedAt: new Date(0), claimExpiresAt: new Date(1), completedAt: new Date(1),
  });
  const existing = await sync();
  assert.equal(existing.createdCount, 0);
  await until(() => ReviewReplyDraft.exists({ workspace, reviewId: 'legacy-failed' }), 'reconciliation of existing failed review');

  await GoogleReview.create({ ...fields, reviewId: 'retry', rating: 5 });
  const manual = async () => (await (await post('generate', { ...scope, reviewId: 'retry' })).json()).jobId;
  const failedId = await manual();
  await until(async () => (await reviewDraftBackfillState({ ...scope, reviewId: 'retry' })).state === 'failed', 'retained failed job');
  assert.equal((await state()).generation.find((record) => record.reviewId === 'retry').status, 'GENERATION_FAILED');
  assert.equal(await manual(), failedId);
  await until(() => ReviewReplyDraft.exists({ workspace, reviewId: 'retry' }), 'retry after worker failure');
  assert.equal(await ReviewReplyDraft.countDocuments({ workspace, reviewId: 'retry' }), 1);
  assert.deepEqual(errors, []);

  await worker.close();
  const fixture = `data:text/javascript,${encodeURIComponent(`
    globalThis.fetch = async () => Response.json({
      candidates: [{ content: { parts: [{ text: '{"content":"Worker entry point verified."}' }] } }],
    });
  `)}`;
  workerProcess = spawn(process.execPath, ['--import', fixture, 'worker.js'], {
    cwd: new URL('../', import.meta.url),
    env: {
      ...process.env, MONGODB_URI: `${mongo.replace(/\/$/, '')}/${name}`,
      REDIS_URL: redis, JOB_QUEUE_NAME: name, REVIEW_POLLING_ENABLED: 'false',
      GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '', GOOGLE_REDIRECT_URI: '', GOOGLE_TOKEN_ENCRYPTION_KEY: '',
      GEMINI_API_KEY: name, GEMINI_MODEL: 'test-model', AUTOMATIC_REVIEW_PUBLISHING_ENABLED: 'false',
    },
    windowsHide: true,
  });
  let workerOutput = '';
  workerProcess.stdout.on('data', (data) => { workerOutput += data; });
  workerProcess.stderr.on('data', (data) => { workerOutput += data; });
  await until(() => {
    assert.equal(workerProcess.exitCode, null, workerOutput);
    return workerOutput.includes('BullMQ worker ready');
  }, 'worker.js startup');
  const legacy = await GoogleReview.create({ ...fields, reviewId: 'legacy-queue-job', rating: 5 });
  await enqueueReviewProcessing({ ...scope, googleReviewId: legacy.reviewId, googleReviewDocumentId: legacy._id });
  const saved = await until(() => ReviewReplyDraft.findOne({ workspace, reviewId: legacy.reviewId }).lean(), 'legacy job consumption by worker.js');
  assert.equal(saved.generatedReply, 'Worker entry point verified.');
  assert.equal(saved.status, 'GENERATED');
  await GoogleReview.create({ ...fields, reviewId: 'current-queue-job', rating: 5 });
  assert.equal((await post('backfill', scope)).status, 202);
  await until(() => ReviewReplyDraft.exists({ workspace, reviewId: 'current-queue-job', status: 'GENERATED' }), 'current backfill consumption by worker.js');
  const publishing = await queue.add('AUTOMATIC_REVIEW_PUBLISH', {});
  const blocked = await until(async () => (await queue.getJob(publishing.id))?.returnvalue, 'worker blocks automatic publishing');
  assert.deepEqual(blocked, { status: 'DISABLED', reasonCode: 'publishing_disabled' });
});
