import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import bcrypt from 'bcryptjs';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { readJwtConfig, signAccessToken } from '../config/jwt.js';
import { requireAuth } from '../middleware/authMiddleware.js';
import { requireTenantAccess } from '../middleware/tenantMiddleware.js';
import Business from '../models/Business.js';
import User, { USER_ROLES } from '../models/User.js';
import createAuthRoutes from '../routes/authRoutes.js';

const secret = randomBytes(32).toString('hex');
const jwtConfig = readJwtConfig({ JWT_SECRET: secret, JWT_EXPIRES_IN: '1h' });
const password = 'A test password with enough characters';

function mockDatabase(t) {
  const users = new Map();
  const businesses = new Map();
  const key = (value) => String(value);
  const duplicateEmail = () => Object.assign(new Error('Duplicate email'), { code: 11000, keyPattern: { email: 1 } });

  // Substitute the persistence operations while using actual Mongoose models and hooks.
  class TestSession {
    transaction = {};
    users = [];
    businesses = [];

    async withTransaction(callback) {
      const result = await callback();
      for (const user of this.users) {
        if ([...users.values()].some(({ email }) => email === user.email)) throw duplicateEmail();
      }
      for (const user of this.users) users.set(key(user._id), user);
      for (const business of this.businesses) businesses.set(key(business._id), business);
      return result;
    }

    async endSession() {}
  }
  t.mock.method(User.db, 'startSession', async () => new TestSession());

  t.mock.method(User.collection, 'insertOne', async (user, { session }) => {
    assert.ok(session, 'Registration must save the user in a transaction');
    session.users.push(user);
    return { acknowledged: true, insertedId: user._id };
  });

  t.mock.method(Business.collection, 'insertOne', async (business, { session }) => {
    assert.ok(session?.users.some((user) => user._id.equals(business.owner)));
    if (business.businessName === 'Failed tenant') throw new Error('Simulated business insert failure');
    session.businesses.push(business);
    return { acknowledged: true, insertedId: business._id };
  });

  t.mock.method(User.collection, 'findOne', async (filter, { projection } = {}) => {
    const user = filter._id ? users.get(key(filter._id)) : [...users.values()].find(({ email }) => email === filter.email);
    if (!user || (filter.isActive !== undefined && filter.isActive !== user.isActive)) return null;
    const result = { ...user };
    if (projection) delete result.password;
    return result;
  });

  t.mock.method(Business.collection, 'findOne', async (filter) => {
    const business = businesses.get(key(filter._id));
    if (!business) return null;
    const [ownerFilter, memberFilter] = filter.$or;
    const { user, role } = memberFilter.members.$elemMatch;
    const hasAccess = business.owner.equals(ownerFilter.owner) ||
      business.members.some((member) => member.user.equals(user) && member.role === role);
    return hasAccess ? { _id: business._id, owner: business.owner } : null;
  });

  return { users, businesses };
}

test('JWT configuration validates secrets and interprets numeric lifetimes in seconds', () => {
  assert.equal(readJwtConfig({ JWT_SECRET: secret, JWT_EXPIRES_IN: '900' }).expiresIn, 900);
  assert.equal(jwtConfig.expiresIn, 3600);
  assert.throws(() => readJwtConfig({ JWT_EXPIRES_IN: '1h' }), /JWT_SECRET/);
  assert.throws(() => readJwtConfig({ JWT_SECRET: secret, JWT_EXPIRES_IN: '0s' }), /JWT_EXPIRES_IN/);
});

test('authentication and tenant isolation over HTTP', async (t) => {
  const { users, businesses } = mockDatabase(t);
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRoutes(jwtConfig));
  const tenantResponse = (req, res) => res.json(req.tenant);
  app.get('/test/businesses/:businessId', requireAuth(jwtConfig), requireTenantAccess(), tenantResponse);
  app.get('/test/businesses/:businessId/owner', requireAuth(jwtConfig), requireTenantAccess({ ownerOnly: true }), tenantResponse);
  app.use((error, _req, res, _next) => {
    if (error.message !== 'Simulated business insert failure') t.diagnostic(error.stack);
    res.status(500).json({ error: 'Internal server error.' });
  });

  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  await once(server, 'listening');

  async function request(path, { data, token } = {}) {
    const headers = {};
    if (data) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: data ? 'POST' : 'GET',
      headers,
      body: data ? JSON.stringify(data) : undefined,
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  }

  const register = (data = {}) => request('/api/auth/register', {
    data: { name: '  First Owner ', email: '  Owner@Example.test ', password, businessName: '  First Business ', ...data },
  });
  const login = (data) => request('/api/auth/login', { data: { email: 'OWNER@example.test', password, ...data } });
  const me = (token) => request('/api/auth/me', { token });
  const registration = await register();
  assert.equal(registration.status, 201, JSON.stringify(registration.body));

  await t.test('registration creates the owner and business with a normalized email and a hashed password', async () => {
    assert.equal(registration.headers.get('Cache-Control'), 'no-store');
    const { user, business, token } = registration.body;
    assert.deepEqual(user, { id: user.id, name: 'First Owner', email: 'owner@example.test', role: USER_ROLES.BUSINESS_OWNER, isActive: true });
    assert.equal(business.businessName, 'First Business');
    const storedUser = users.get(user.id);
    assert.ok(storedUser.createdAt instanceof Date);
    assert.ok(storedUser.updatedAt instanceof Date);
    assert.notEqual(storedUser.password, password);
    assert.ok(await bcrypt.compare(password, storedUser.password));
    assert.equal(User.hydrate(storedUser).toJSON().password, undefined);
    assert.equal(User.hydrate(storedUser).toObject().password, undefined);
    assert.equal(String(businesses.get(business.id).owner), user.id);
    const claims = jwt.decode(token);
    assert.equal(claims.sub, user.id);
    assert.equal(claims.exp - claims.iat, 3600);

    assert.equal((await register({ email: 'owner@EXAMPLE.test' })).status, 409);
    assert.equal(users.size, 1);
    assert.equal(businesses.size, 1);
  });

  await t.test('registration rejects invalid fields and public role escalation', async () => {
    for (const fields of [
      { name: ' ' }, { email: 'invalid' }, { password: 'short' }, { password: '🔑'.repeat(19) },
      { businessName: ' ' }, { role: USER_ROLES.SUPER_ADMIN }, { role: USER_ROLES.TEAM_MEMBER },
    ]) {
      assert.equal((await register({ email: 'new@example.test', ...fields })).status, 400);
    }
    assert.equal(users.size, 1);
  });

  await t.test('registration rolls back on business insert failure and can be retried', async () => {
    const email = 'second@example.test';
    assert.equal((await register({ email, businessName: 'Failed tenant' })).status, 500);
    assert.equal(users.size, 1);
    assert.equal(businesses.size, 1);
    const retry = await register({ email, name: 'Second Owner', businessName: undefined });
    assert.equal(retry.status, 201);
    assert.equal(retry.body.business.businessName, "Second Owner's Business");
  });

  await t.test('login returns a usable token without the password and rejects invalid credentials', async () => {
    const result = await login();
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.user, registration.body.user);
    assert.deepEqual((await me(result.body.token)).body, { user: result.body.user });

    const wrongPassword = await login({ password: 'wrong' });
    const unknownUser = await login({ email: 'unknown@example.test' });
    assert.equal(wrongPassword.status, 401);
    assert.equal(unknownUser.status, 401);
    assert.deepEqual(wrongPassword.body, unknownUser.body);
    assert.equal((await login({ password: ['malformed'] })).status, 400);
  });

  await t.test('protected routes reject missing, invalid, expired, and inactive credentials', async () => {
    const { token, user } = registration.body;
    const expired = signAccessToken(user.id, { ...jwtConfig, expiresIn: -1 });
    const wrongSignature = signAccessToken(user.id, { ...jwtConfig, secret: randomBytes(32) });
    const wrongAudience = jwt.sign({}, secret, { subject: user.id, expiresIn: 60, issuer: 'technovahub-business', audience: 'different-api' });
    for (const invalidToken of [undefined, 'invalid', expired, wrongSignature, wrongAudience]) {
      const result = await me(invalidToken);
      assert.equal(result.status, 401);
      assert.equal(result.headers.get('WWW-Authenticate'), 'Bearer');
    }

    const storedUser = users.get(user.id);
    storedUser.isActive = false;
    try {
      assert.equal((await me(token)).status, 401);
      assert.equal((await login()).status, 401);
    } finally {
      storedUser.isActive = true;
    }
    assert.equal((await me(token)).status, 200);
  });

  await t.test('tenant isolation uses current ownership and membership for every request', async () => {
    const { user, business, token } = registration.body;
    const secondUser = [...users.values()].find(({ email }) => email === 'second@example.test');
    const secondBusiness = [...businesses.values()].find(({ owner }) => owner.equals(secondUser._id));
    const secondToken = signAccessToken(secondUser._id, jwtConfig);
    const getTenant = (id, bearerToken, suffix = '') => request(`/test/businesses/${id}${suffix}`, { token: bearerToken });

    assert.equal((await getTenant(business.id)).status, 401);
    assert.equal((await getTenant('invalid', token)).status, 400);
    const ownerAccess = await getTenant(business.id, token, '/owner');
    assert.equal(ownerAccess.status, 200);
    assert.deepEqual(ownerAccess.body, { businessId: business.id, role: USER_ROLES.BUSINESS_OWNER });
    const crossTenant = await getTenant(secondBusiness._id, token);
    const missingTenant = await getTenant(new mongoose.Types.ObjectId(), token);
    assert.equal(crossTenant.status, 404);
    assert.deepEqual(crossTenant.body, missingTenant.body);

    secondBusiness.members.push({ user: users.get(user.id)._id, role: USER_ROLES.TEAM_MEMBER });
    const memberAccess = await getTenant(secondBusiness._id, token);
    assert.equal(memberAccess.status, 200);
    assert.deepEqual(memberAccess.body, { businessId: String(secondBusiness._id), role: USER_ROLES.TEAM_MEMBER });
    assert.equal((await getTenant(secondBusiness._id, token, '/owner')).status, 403);
    secondBusiness.members.length = 0;
    assert.equal((await getTenant(secondBusiness._id, token)).status, 404);

    secondUser.role = USER_ROLES.SUPER_ADMIN;
    assert.equal((await getTenant(business.id, secondToken)).status, 404);
    assert.equal((await getTenant(secondBusiness._id, secondToken, '/owner')).status, 200);
  });
});
