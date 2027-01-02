import assert from 'node:assert/strict';
import test from 'node:test';
import { createDevelopmentCreativeTestingController } from '../routes/developmentCreativeTestingRoutes.js';

const response = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } });

test('creative testing endpoint is disabled outside development mode', async () => {
  let called = false;
  const controller = createDevelopmentCreativeTestingController({ env: { NODE_ENV: 'production', TECHNOVAHUB_DEV_PROMOTIONAL_IMAGE_TEST: 'true' }, runTest: async () => { called = true; } });
  const result = response();
  await controller({ user: { role: 'business_owner' } }, result);
  assert.equal(result.statusCode, 404);
  assert.equal(result.body.code, 'creative_testing_disabled');
  assert.equal(called, false);
});

test('creative testing endpoint requires owner or administrator', async () => {
  let called = false;
  const controller = createDevelopmentCreativeTestingController({ env: { NODE_ENV: 'development', TECHNOVAHUB_DEV_PROMOTIONAL_IMAGE_TEST: 'true' }, runTest: async () => { called = true; } });
  const result = response();
  await controller({ user: { role: 'team_member' } }, result);
  assert.equal(result.statusCode, 403);
  assert.equal(called, false);
});

test('production creative testing requires the explicit flag and allows repeated authorized requests during the temporary test window', async () => {
  let called = 0;
  const env = { NODE_ENV: 'production', TECHNOVAHUB_PROD_PROMOTIONAL_IMAGE_TEST: 'true' };
  const controller = createDevelopmentCreativeTestingController({ env, runTest: async () => { called += 1; return { status: 'GENERATED', draft: { status: 'DRAFT', approvalStatus: 'PENDING' } }; } });
  const ownerResult = response();
  await controller({ user: { role: 'business_owner' } }, ownerResult);
  assert.equal(ownerResult.statusCode, 201);
  const adminResult = response();
  await controller({ user: { role: 'administrator' } }, adminResult);
  assert.equal(adminResult.statusCode, 201);
  assert.equal(called, 2);
});

test('creative testing rejects concurrent generation in the same process', async () => {
  let release;
  const running = new Promise((resolve) => { release = resolve; });
  const controller = createDevelopmentCreativeTestingController({ env: { NODE_ENV: 'production', TECHNOVAHUB_PROD_PROMOTIONAL_IMAGE_TEST: 'true' }, runTest: async () => { await running; return { status: 'GENERATED', draft: { status: 'DRAFT', approvalStatus: 'PENDING' } }; } });
  const first = controller({ user: { role: 'administrator' } }, response());
  await new Promise((resolve) => setImmediate(resolve));
  const second = response();
  await controller({ user: { role: 'administrator' } }, second);
  assert.equal(second.statusCode, 409);
  release();
  await first;
});

test('creative testing response is sanitized and reports no production actions', async () => {
  const controller = createDevelopmentCreativeTestingController({
    env: { NODE_ENV: 'development', TECHNOVAHUB_DEV_PROMOTIONAL_IMAGE_TEST: 'true' },
    runTest: async () => ({ status: 'GENERATED', deduplicated: false, slotKey: 'dev-slot', draft: { _id: 'draft-1', title: 'Test title', content: 'Test caption', suggestedCta: 'Learn more', status: 'DRAFT', approvalStatus: 'PENDING' }, media: null }),
  });
  const result = response();
  await controller({ user: { role: 'administrator' } }, result);
  assert.equal(result.statusCode, 201);
  assert.deepEqual(result.body.caption, { title: 'Test title', content: 'Test caption', suggestedCta: 'Learn more' });
  assert.deepEqual(result.body.safeguards, { draftStatus: 'DRAFT', approvalStatus: 'PENDING', publicationCreated: false, uploadedToGoogleDrive: false, scheduled: false, instagramAction: false });
});

test('creative testing controller logs correlation-safe entry and exit events', async () => {
  const events = [];
  const logger = { info: (message, data) => events.push({ message, data }) };
  const controller = createDevelopmentCreativeTestingController({
    logger,
    env: { NODE_ENV: 'development', TECHNOVAHUB_DEV_PROMOTIONAL_IMAGE_TEST: 'true' },
    runTest: async () => ({ status: 'GENERATED', draft: { status: 'DRAFT', approvalStatus: 'PENDING' } }),
  });
  const result = response();
  await controller({ id: 'creative-request-1', user: { role: 'administrator' } }, result);
  assert.deepEqual(events.map((event) => event.message), ['Creative Testing controller entered', 'Creative Testing controller exited']);
  assert.ok(events.every((event) => event.data.requestId === 'creative-request-1'));
  assert.equal(events[1].data.status, 201);
});
