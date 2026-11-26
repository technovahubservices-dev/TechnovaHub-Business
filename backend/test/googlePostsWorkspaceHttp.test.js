import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import mongoose from 'mongoose';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { signAccessToken } from '../config/jwt.js';
import User from '../models/User.js';
import Business from '../models/Business.js';
import WorkspaceMembership from '../models/WorkspaceMembership.js';
import GoogleConnection from '../models/GoogleConnection.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import createGoogleRoutes from '../routes/googleRoutes.js';
import { encryptToken } from '../utils/tokenEncryption.js';

test('workspace-aware Posts HTTP routes isolate connections and refresh the selected connection', async (t) => {
  const oldReady = mongoose.connection.readyState; mongoose.connection.readyState = 1; t.after(() => { mongoose.connection.readyState = oldReady; });
  const key = randomBytes(32); const jwtConfig = { secret: randomBytes(32), expiresIn: 300 };
  const [aUser, bUser, aWs, bWs, aConn, aOther, bConn] = ['507f1f77bcf86cd799439031', '507f1f77bcf86cd799439032', '507f1f77bcf86cd799439033', '507f1f77bcf86cd799439034', '507f1f77bcf86cd799439035', '507f1f77bcf86cd799439036', '507f1f77bcf86cd799439037'].map((id) => new mongoose.Types.ObjectId(id));
  const users = [{ _id: aUser, email: 'a-post@example.test', role: 'business_owner', isActive: true, activeWorkspace: aWs }, { _id: bUser, email: 'b-post@example.test', role: 'business_owner', isActive: true, activeWorkspace: bWs }];
  const makeConn = (id, user, workspace, access, expires = Date.now() + 3600000) => ({ _id: id, user, workspace, credentials: { access: encryptToken(access, key, `google:${user}:access`), refresh: encryptToken(`refresh-${access}`, key, `google:${user}:refresh`), expiresAt: new Date(expires) } });
  const connections = [makeConn(aConn, aUser, aWs, 'post-a'), makeConn(aOther, aUser, aWs, 'post-other'), makeConn(bConn, bUser, bWs, 'post-b')];
  const memberships = new Set([`${aWs}:${aUser}`, `${bWs}:${bUser}`]);
  const links = new Map([[`${aWs}:100`, aConn], [`${aWs}:101`, aOther], [`${bWs}:200`, bConn]]);
  const chain = (value) => ({ select: () => ({ lean: async () => value }) });
  t.mock.method(User.collection, 'findOne', async ({ _id }) => users.find((u) => u._id.equals(_id)) ?? null);
  t.mock.method(Business, 'findById', (id) => chain(users.some((u) => String(u.activeWorkspace) === String(id)) ? { _id: id, owner: users.find((u) => String(u.activeWorkspace) === String(id))._id } : null));
  t.mock.method(Business, 'exists', async ({ _id, owner }) => String(_id) === String(aWs) && String(owner) === String(aUser));
  t.mock.method(Business, 'updateOne', async () => ({ matchedCount: 1 }));
  t.mock.method(WorkspaceMembership, 'exists', async ({ workspace, user }) => memberships.has(`${workspace}:${user}`));
  t.mock.method(GoogleConnection, 'find', (filter) => chain(connections.filter((c) => (!filter._id || String(c._id) === String(filter._id)) && (!filter.workspace || String(c.workspace) === String(filter.workspace)))));
  t.mock.method(GoogleConnection, 'findOne', (filter) => chain(connections.find((c) => (!filter._id || String(c._id) === String(filter._id)) && (!filter.user || String(c.user) === String(filter.user)) && (!filter.workspace || String(c.workspace) === String(filter.workspace)))));
  t.mock.method(GoogleConnection, 'exists', async ({ _id, workspace }) => connections.some((c) => String(c._id) === String(_id) && String(c.workspace) === String(workspace)));
  t.mock.method(GoogleConnection, 'findOneAndUpdate', (filter, update) => { const row = connections.find((c) => String(c._id) === String(filter._id)); if (row) Object.assign(row, update.$set ?? {}); return chain(row); });
  t.mock.method(GoogleConnection, 'updateOne', async (filter, update) => { const row = connections.find((c) => String(c._id) === String(filter._id)); if (row) Object.assign(row, update.$set ?? {}); return { matchedCount: row ? 1 : 0 }; });
  t.mock.method(GoogleLocationLink, 'findOne', (filter) => chain(links.get(`${filter.workspace}:${String(filter.locationResource).split('/').at(-1)}`) ? { googleConnection: links.get(`${filter.workspace}:${String(filter.locationResource).split('/').at(-1)}`) } : null));
  t.mock.method(GoogleLocationLink, 'exists', async () => true);
  const calls = []; const posts = {
    list: async (token, parent) => { calls.push(['list', token]); return { localPosts: [{ name: `${parent}/localPosts/p1`, topicType: 'STANDARD', summary: 'Hello', state: 'LIVE' }] }; },
    create: async (token, parent, data) => { calls.push(['create', token]); return { name: `${parent}/localPosts/new`, ...data, state: 'PROCESSING' }; },
    get: async (token) => { calls.push(['get', token]); return { topicType: 'STANDARD' }; },
    update: async (token, name, data) => { calls.push(['update', token]); return { name, ...data, state: 'LIVE' }; },
    remove: async (token) => { calls.push(['remove', token]); },
  };
  let refreshFail = false; const refresh = async (token) => { if (refreshFail) throw { response: { data: { error: 'invalid_grant' } } }; calls.push(['refresh', token]); return { access_token: 'post-a-refreshed', expiry_date: Date.now() + 3600000 }; };
  const app = express(); app.use(express.json()); app.use('/api/google', createGoogleRoutes(jwtConfig, { encryptionKey: key }, { refresh }, undefined, posts));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => new Promise((resolve) => server.close(resolve)));
  const request = (user, workspace, location, connectionId, path = 'posts', options = {}) => fetch(`http://127.0.0.1:${server.address().port}/api/google/businesses/${workspace}/accounts/100/locations/${location}/${path}?connectionId=${connectionId ?? ''}`, { ...options, headers: { Authorization: `Bearer ${signAccessToken(user, jwtConfig)}`, ...(options.body ? { 'Content-Type': 'application/json' } : {}) } });
  const ownResponse = await request(aUser, aWs, '100', aConn);
  assert.equal(ownResponse.status, 200);
  const ownBody = await ownResponse.text();
  assert.doesNotMatch(ownBody, /post-a|refresh-a|access_token|client_secret|encrypted/);
  assert.equal(calls.at(-1)[1], 'post-a');
  assert.equal((await request(bUser, bWs, '200', bConn)).status, 200);
  assert.equal(calls.at(-1)[1], 'post-b');
  assert.equal((await request(aUser, aWs, '200', bConn)).status, 404);
  assert.equal((await request(aUser, aWs, '100', '')).status, 409);
  assert.equal((await request(aUser, aWs, '101', aConn)).status, 409);
  assert.equal((await request(aUser, aWs, '101', aOther)).status, 200);
  assert.equal(calls.at(-1)[1], 'post-other');
  assert.equal((await request(aUser, aWs, '100', aConn, 'posts', { method: 'POST', body: JSON.stringify({ topicType: 'STANDARD', summary: 'Missing confirmation' }) })).status, 400);
  assert.equal((await request(aUser, aWs, '100', aConn, 'posts', { method: 'POST', body: JSON.stringify({ confirmed: true, topicType: 'INVALID', summary: 'Bad type' }) })).status, 400);
  assert.equal((await request(aUser, aWs, '100', aConn, 'posts', { method: 'POST', body: JSON.stringify({ confirmed: true, topicType: 'STANDARD', summary: 'Hello' }) })).status, 201);
  assert.equal((await request(aUser, aWs, '100', aConn, 'posts/p1', { method: 'PATCH', body: JSON.stringify({ confirmed: true, topicType: 'STANDARD', summary: 'Updated' }) })).status, 200);
  assert.equal((await request(aUser, aWs, '100', aConn, 'posts/p1', { method: 'DELETE', body: JSON.stringify({ confirmed: true }) })).status, 204);
  connections[0].credentials.expiresAt = new Date(Date.now() - 1000); assert.equal((await request(aUser, aWs, '100', aConn)).status, 200); assert.equal(calls.at(-1)[1], 'post-a-refreshed');
  refreshFail = true; connections[0].credentials.expiresAt = new Date(Date.now() - 1000); assert.equal((await request(aUser, aWs, '100', aConn)).status, 409);

  // Membership and connection lifecycle checks remain enforced at the HTTP boundary.
  memberships.delete(`${aWs}:${aUser}`);
  assert.equal((await request(aUser, aWs, '100', aConn)).status, 403);
  memberships.add(`${aWs}:${aUser}`);
  connections[0].credentials.expiresAt = new Date(Date.now() + 3600000);
  connections[0].credentials = undefined;
  assert.equal((await request(aUser, aWs, '100', aConn)).status, 409);
  connections[0].credentials = { access: encryptToken('post-a', key, `google:${aUser}:access`), refresh: encryptToken('refresh-post-a', key, `google:${aUser}:refresh`), expiresAt: new Date(Date.now() + 3600000) };
  connections[0].reconnectRequired = true;
  assert.equal((await request(aUser, aWs, '100', aConn)).status, 409);
  connections[0].reconnectRequired = false;
});
