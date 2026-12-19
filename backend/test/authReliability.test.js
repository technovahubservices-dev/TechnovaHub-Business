import assert from 'node:assert/strict';
import test from 'node:test';
import bcrypt from 'bcryptjs';
import { randomBytes } from 'node:crypto';
import { readJwtConfig } from '../config/jwt.js';
import { createAuthController } from '../controllers/authController.js';
import User from '../models/User.js';

const password = 'A slow database test password';
const jwtConfig = readJwtConfig({ JWT_SECRET: randomBytes(32).toString('hex'), JWT_EXPIRES_IN: '1h' });

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; },
  };
}

function request() {
  return { body: { email: 'owner@example.test', password } };
}

test('login waits for a slow user lookup and returns a token after password verification', async (t) => {
  const passwordHash = await bcrypt.hash(password, 4);
  t.mock.method(User, 'findOne', () => ({ select: () => ({ lean: async () => { await new Promise((resolve) => setTimeout(resolve, 25)); return { _id: 'user-1', name: 'Owner', email: 'owner@example.test', role: 'business_owner', isActive: true, password: passwordHash }; } }) }));

  const res = response();
  await createAuthController(jwtConfig).login(request(), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.user.email, 'owner@example.test');
  assert.ok(res.body.token);
});

test('login converts a database failure into a retryable readiness response without exposing details', async (t) => {
  t.mock.method(User, 'findOne', () => ({ select: () => ({ lean: async () => { throw Object.assign(new Error('MongoServerSelectionError secret-value'), { code: 'ETIMEDOUT' }); } }) }));

  const logs = [];
  const originalInfo = console.info;
  console.info = (...args) => logs.push(args);
  t.after(() => { console.info = originalInfo; });

  const res = response();
  await createAuthController(jwtConfig).login(request(), res);

  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.body, {
    error: 'Authentication service is temporarily unavailable. Please try again.',
    code: 'database_not_ready',
  });
  assert.doesNotMatch(JSON.stringify(logs), /secret-value|owner@example\.test|slow database test password/);
});
