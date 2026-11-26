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

const ids = ['507f1f77bcf86cd799439011', '507f1f77bcf86cd799439012', '507f1f77bcf86cd799439013', '507f1f77bcf86cd799439014', '507f1f77bcf86cd799439015'].map((id) => new mongoose.Types.ObjectId(id));
const [userA, userB, workspaceA, workspaceB, connectionA] = ids;
const connectionB = new mongoose.Types.ObjectId('507f1f77bcf86cd799439016');
const connectionC = new mongoose.Types.ObjectId('507f1f77bcf86cd799439017');
const key = randomBytes(32);
const jwtConfig = { secret: randomBytes(32), expiresIn: 300 };
const records = {
  users: [{ _id: userA, name: 'A', email: 'a@example.test', role: 'business_owner', isActive: true, activeWorkspace: workspaceA }, { _id: userB, name: 'B', email: 'b@example.test', role: 'business_owner', isActive: true, activeWorkspace: workspaceB }],
  connections: [
    { _id: connectionA, user: userA, workspace: workspaceA, credentials: { access: encryptToken('access-a', key, `google:${userA}:access`), refresh: encryptToken('refresh-a', key, `google:${userA}:refresh`), expiresAt: new Date(Date.now() + 3600000) } },
    { _id: connectionB, user: userB, workspace: workspaceB, credentials: { access: encryptToken('access-b', key, `google:${userB}:access`), refresh: encryptToken('refresh-b', key, `google:${userB}:refresh`), expiresAt: new Date(Date.now() + 3600000) } },
    { _id: connectionC, user: userA, workspace: workspaceA, credentials: { access: encryptToken('access-c', key, `google:${userA}:access`), refresh: encryptToken('refresh-c', key, `google:${userA}:refresh`), expiresAt: new Date(Date.now() + 3600000) } },
  ],
};
const chain = (value) => ({ select: () => ({ lean: async () => value }) });

test('workspace-aware review HTTP routes select only authorized connections', async (t) => {
  const originalReady = mongoose.connection.readyState;
  mongoose.connection.readyState = 1;
  t.after(() => { mongoose.connection.readyState = originalReady; });
  t.mock.method(User.collection, 'findOne', async ({ _id }) => records.users.find((u) => u._id.equals(_id)) ?? null);
  t.mock.method(Business, 'findById', () => chain({ _id: workspaceA, owner: userA }));
  t.mock.method(Business, 'exists', async ({ _id, owner }) => String(_id) === String(workspaceA) && String(owner) === String(userA));
  t.mock.method(WorkspaceMembership, 'exists', async ({ workspace, user, status }) => String(workspace) === String(workspaceA) && String(user) === String(userA) && status === 'active');
  t.mock.method(GoogleConnection, 'find', (filter) => chain(records.connections.filter((c) => (!filter._id || String(c._id) === String(filter._id)) && (!filter.workspace || String(c.workspace) === String(filter.workspace)))));
  t.mock.method(GoogleConnection, 'findOne', (filter) => chain(records.connections.find((c) => (!filter._id || String(c._id) === String(filter._id)) && (!filter.user || String(c.user) === String(filter.user)) && (!filter.workspace || String(c.workspace) === String(filter.workspace)))));
  t.mock.method(GoogleConnection, 'exists', async ({ _id, workspace }) => records.connections.some((c) => String(c._id) === String(_id) && String(c.workspace) === String(workspace)));
  t.mock.method(GoogleLocationLink, 'findOne', (filter) => chain(filter.workspace === workspaceA && filter.locationResource.endsWith('/locations/100') ? { googleConnection: connectionA } : filter.workspace === workspaceA && filter.locationResource.endsWith('/locations/200') ? { googleConnection: connectionB } : null));
  t.mock.method(GoogleLocationLink, 'exists', async () => true);

  const calls = [];
  const reviews = {
    list: async (token, parent) => { calls.push(['list', token, parent]); return { reviews: [], averageRating: null, totalReviewCount: 0 }; },
    get: async () => ({ name: 'accounts/100/locations/100/reviews/r1', reviewer: {}, starRating: 'FIVE', reviewReply: { comment: 'existing' } }),
    updateReply: async (token) => { calls.push(['update', token]); return { comment: 'ok', updateTime: new Date().toISOString() }; },
    deleteReply: async (token) => { calls.push(['delete', token]); },
  };
  const app = express(); app.use(express.json());
  app.use('/api/google', createGoogleRoutes(jwtConfig, { encryptionKey: key }, { refresh: async (token) => ({ access_token: `${token}-refreshed`, expiry_date: Date.now() + 3600000 }) }, undefined, undefined, reviews));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => new Promise((resolve) => server.close(resolve)));
  const token = signAccessToken(userA, jwtConfig);
  const request = (path, options = {}) => fetch(`http://127.0.0.1:${server.address().port}/api/google${path}`, { ...options, headers: { Authorization: `Bearer ${token}`, ...(options.body ? { 'Content-Type': 'application/json' } : {}) } });
  const query = (connectionId, locationId = '100', workspaceId = workspaceA) => `/reviews?businessId=${workspaceId}&accountId=100&locationId=${locationId}&connectionId=${connectionId}`;

  const selected = await request(query(String(connectionA))); assert.equal(selected.status, 200);
  assert.deepEqual(calls[0], ['list', 'access-a', 'accounts/100/locations/100']);
  const wrongConnection = await request(query(String(connectionB))); assert.equal(wrongConnection.status, 404);
  const staleLink = await request(query(String(connectionA), '200')); assert.equal(staleLink.status, 409); assert.equal((await staleLink.json()).code, 'connection_location_mismatch');
  const missing = await request(query(String(connectionA), '300')); assert.equal(missing.status, 409); assert.equal((await missing.json()).code, 'location_not_linked');
  const reply = await request(`/reviews/r1/reply?businessId=${workspaceA}&accountId=100&locationId=100&connectionId=${connectionA}`, { method: 'PUT', body: JSON.stringify({ comment: 'Thanks' }) }); assert.equal(reply.status, 200);
  const deleted = await request(`/reviews/r1/reply?businessId=${workspaceA}&accountId=100&locationId=100&connectionId=${connectionA}`, { method: 'DELETE' }); assert.equal(deleted.status, 204);
  assert.deepEqual(calls.slice(-2).map(([operation, tokenValue]) => [operation, tokenValue]), [['update', 'access-a'], ['delete', 'access-a']]);
  assert.doesNotMatch(JSON.stringify(await selected.clone().json()), /refresh-a|access-a|encrypted/);
});

test('independent workspace retrieval and selected-connection refresh stay isolated', async (t) => {
  const originalReady = mongoose.connection.readyState; mongoose.connection.readyState = 1; t.after(() => { mongoose.connection.readyState = originalReady; });
  const aUser = new mongoose.Types.ObjectId('507f1f77bcf86cd799439021');
  const bUser = new mongoose.Types.ObjectId('507f1f77bcf86cd799439022');
  const aWorkspace = new mongoose.Types.ObjectId('507f1f77bcf86cd799439023');
  const bWorkspace = new mongoose.Types.ObjectId('507f1f77bcf86cd799439024');
  const aConnection = new mongoose.Types.ObjectId('507f1f77bcf86cd799439025');
  const aOtherConnection = new mongoose.Types.ObjectId('507f1f77bcf86cd799439026');
  const bConnection = new mongoose.Types.ObjectId('507f1f77bcf86cd799439027');
  const userRows = [{ _id: aUser, name: 'A', email: 'a2@example.test', role: 'business_owner', isActive: true, activeWorkspace: aWorkspace }, { _id: bUser, name: 'B', email: 'b2@example.test', role: 'business_owner', isActive: true, activeWorkspace: bWorkspace }];
  const make = (id, user, workspace, access, expired = false) => ({ _id: id, user, workspace, credentials: { access: encryptToken(access, key, `google:${user}:access`), refresh: encryptToken(`refresh-${access}`, key, `google:${user}:refresh`), expiresAt: new Date(Date.now() + (expired ? -1000 : 3600000)) } });
  const rows = [make(aConnection, aUser, aWorkspace, 'a-expired', true), make(aOtherConnection, aUser, aWorkspace, 'a-other'), make(bConnection, bUser, bWorkspace, 'b-access')];
  const memberships = new Set([`${aWorkspace}:${aUser}`, `${bWorkspace}:${bUser}`]);
  const linked = new Map([[`${aWorkspace}:100`, aConnection], [`${aWorkspace}:101`, aOtherConnection], [`${bWorkspace}:200`, bConnection]]);
  const chainValue = (value) => ({ select: () => ({ lean: async () => value }) });
  t.mock.method(User.collection, 'findOne', async ({ _id }) => userRows.find((u) => u._id.equals(_id)) ?? null);
  t.mock.method(Business, 'findById', (id) => chainValue(userRows.some((u) => String(u.activeWorkspace) === String(id)) ? { _id: id, owner: userRows.find((u) => String(u.activeWorkspace) === String(id))._id } : null));
  t.mock.method(Business, 'exists', async ({ _id, owner }) => String(_id) === String(aWorkspace) && String(owner) === String(aUser));
  t.mock.method(WorkspaceMembership, 'exists', async ({ workspace, user }) => memberships.has(`${workspace}:${user}`));
  t.mock.method(GoogleConnection, 'find', (filter) => chainValue(rows.filter((r) => (!filter._id || String(r._id) === String(filter._id)) && (!filter.workspace || String(r.workspace) === String(filter.workspace)))));
  t.mock.method(GoogleConnection, 'findOne', (filter) => chainValue(rows.find((r) => (!filter._id || String(r._id) === String(filter._id)) && (!filter.user || String(r.user) === String(filter.user)) && (!filter.workspace || String(r.workspace) === String(filter.workspace)))));
  t.mock.method(GoogleConnection, 'exists', async ({ _id, workspace }) => rows.some((r) => String(r._id) === String(_id) && String(r.workspace) === String(workspace)));
  t.mock.method(GoogleConnection, 'findOneAndUpdate', (filter, update) => { const row = rows.find((r) => String(r._id) === String(filter._id)); if (row) Object.assign(row, update.$set ?? {}); return chainValue(row); });
  t.mock.method(GoogleConnection, 'updateOne', async (filter, update) => { const row = rows.find((r) => String(r._id) === String(filter._id)); if (row) Object.assign(row, update.$set ?? {}); return { matchedCount: row ? 1 : 0 }; });
  t.mock.method(GoogleLocationLink, 'findOne', (filter) => { const connection = linked.get(`${filter.workspace}:${String(filter.locationResource).split('/').at(-1)}`); return chainValue(connection ? { googleConnection: connection } : null); });
  t.mock.method(GoogleLocationLink, 'exists', async () => true);
  const refreshCalls = []; let failRefresh = false; const reviews = { list: async (token, parent) => ({ reviews: [{ name: `${parent}/reviews/r1` }], averageRating: 5, totalReviewCount: 1 }), get: async () => ({ name: 'accounts/200/locations/200/reviews/r1', reviewReply: { comment: 'old' } }), updateReply: async () => ({ comment: 'ok' }), deleteReply: async () => {} };
  const refresh = async (refreshToken) => { refreshCalls.push(refreshToken); if (failRefresh) throw Object.assign(new Error('revoked'), { response: { data: { error: 'invalid_grant' } } }); return { access_token: 'a-refreshed', refresh_token: 'refresh-a-rotated', expiry_date: Date.now() + 3600000 }; };
  const app = express(); app.use(express.json()); app.use('/api/google', createGoogleRoutes(jwtConfig, { encryptionKey: key }, { refresh }, undefined, undefined, reviews));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => new Promise((resolve) => server.close(resolve)));
  const request = (user, path) => fetch(`http://127.0.0.1:${server.address().port}/api/google${path}`, { headers: { Authorization: `Bearer ${signAccessToken(user, jwtConfig)}` } });
  const bResult = await request(bUser, `/reviews?businessId=${bWorkspace}&accountId=200&locationId=200&connectionId=${bConnection}`); assert.equal(bResult.status, 200);
  const bDenied = await request(bUser, `/reviews?businessId=${bWorkspace}&accountId=100&locationId=100&connectionId=${aConnection}`); assert.equal(bDenied.status, 404);
  const refreshed = await request(aUser, `/reviews?businessId=${aWorkspace}&accountId=100&locationId=100&connectionId=${aConnection}`); assert.equal(refreshed.status, 200); assert.equal(refreshCalls.length, 1);
  assert.equal(refreshCalls[0], 'refresh-a-expired'); assert.equal(rows[1].credentials.access, rows[1].credentials.access); assert.equal(rows[1].credentials.refresh, rows[1].credentials.refresh);
  rows[0].credentials.expiresAt = new Date(Date.now() - 1000); failRefresh = true;
  assert.equal((await request(aUser, `/reviews?businessId=${aWorkspace}&accountId=100&locationId=100&connectionId=${aConnection}`)).status, 409);
});
