import assert from 'node:assert/strict';
import test from 'node:test';
import { configureReviewPollingSafely, formatStartupError, initializeGooglePostSchedulers } from '../worker.js';

test('worker startup diagnostics expose a sanitized message and stack location', () => {
  const diagnostics = formatStartupError(Object.assign(new Error('MEDIA_SIGNING_SECRET is missing; token=private-value'), { code: 'secret_invalid' }));
  assert.equal(diagnostics.code, 'secret_invalid');
  assert.match(diagnostics.message, /MEDIA_SIGNING_SECRET/);
  assert.doesNotMatch(diagnostics.message, /private-value/);
  assert.match(diagnostics.stackLocation, /^at /);
});

test('review polling registration failure does not abort worker startup', async () => {
  const warnings = [];
  const result = await configureReviewPollingSafely({
    configure: async () => { throw Object.assign(new Error('scheduler unavailable'), { code: 'redis_scheduler_error' }); },
    logger: { warn: (message, details) => warnings.push({ message, details }) },
  });
  assert.equal(result, null);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].details.code, 'redis_scheduler_error');
  assert.match(warnings[0].message, /continuing worker startup/);
});

test('Google Post recovery and generation schedulers initialize independently', () => {
  const initialized = [];
  const logger = { info: (message) => initialized.push(message) };
  const recovery = { stop() {} };
  const generation = { stop() {} };
  const result = initializeGooglePostSchedulers({
    googleConnection: {},
    redisClient: {},
    recover: async () => {},
    generate: async () => {},
    recoveryScheduler: () => recovery,
    generationScheduler: () => generation,
    logger,
  });
  assert.equal(result.recovery, recovery);
  assert.equal(result.generation, generation);
  assert.deepEqual(initialized, [
    'Google Post recovery scheduler initialized',
    'Google Post generation scheduler initialized',
  ]);
});

test('Google Post generation scheduler still initializes without Google credentials', () => {
  let generated = 0;
  const result = initializeGooglePostSchedulers({
    googleConnection: null,
    generate: async () => { generated += 1; },
    generationScheduler: ({ run }) => { void run(); return { stop() {} }; },
    logger: { info() {} },
  });
  assert.equal(result.recovery, null);
  assert.ok(result.generation);
  assert.equal(generated, 1);
});

test('worker passes the configured Google Post polling interval to the scheduler', () => {
  let options;
  initializeGooglePostSchedulers({
    generationIntervalMs: 45_000,
    generate: async () => {},
    generationScheduler: (value) => { options = value; return { stop() {} }; },
    logger: { info() {} },
  });
  assert.equal(options.intervalMs, 45_000);
});
