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
import GoogleReview from '../models/GoogleReview.js';
import ReviewSyncLock from '../models/ReviewSyncLock.js';
import ReviewSyncHistory from '../models/ReviewSyncHistory.js';
import createGoogleRoutes from '../routes/googleRoutes.js';
import { encryptToken } from '../utils/tokenEncryption.js';

const ids = ['507f1f77bcf86cd799439101','507f1f77bcf86cd799439102','507f1f77bcf86cd799439103','507f1f77bcf86cd799439104','507f1f77bcf86cd799439105'].map((id) => new mongoose.Types.ObjectId(id));
const [user, workspace, connection, otherWorkspace, otherLocation] = ids;
const jwtConfig = { secret: randomBytes(32), expiresIn: 300 };
const chain = (value) => ({ select: () => ({ lean: async () => value }) });

test('review synchronization HTTP flow locks, records history, isolates failures and protects credentials', async (t) => {
  const ready = mongoose.connection.readyState; mongoose.connection.readyState = 1;
  t.after(() => { mongoose.connection.readyState = ready; });
  const lockRows = new Map(); const histories = []; const reviews = [];
  // Deliberately keep the user's persisted activeWorkspace different from the
  // tenant selected on the request; sync must use authorized tenant context.
  t.mock.method(User.collection, 'findOne', async () => ({ _id: user, isActive: true, activeWorkspace: otherWorkspace }));
  t.mock.method(Business, 'findById', () => chain({ _id: workspace, owner: user }));
  t.mock.method(Business, 'exists', async () => true);
  t.mock.method(WorkspaceMembership, 'exists', async () => true);
  const key = randomBytes(32);
  const encrypted = { access: encryptToken('selected-token', key, `google:${user}:access`), refresh: encryptToken('refresh-token', key, `google:${user}:refresh`), expiresAt: new Date(Date.now() + 3600000) };
  t.mock.method(GoogleConnection, 'find', () => chain([{ _id: connection, user, workspace, credentials: encrypted }]));
  t.mock.method(GoogleConnection, 'findOne', () => chain({ _id: connection, user, workspace, credentials: encrypted }));
  t.mock.method(GoogleLocationLink, 'findOne', () => chain({ _id: ids[0], googleConnection: connection }));
  t.mock.method(ReviewSyncLock, 'create', async (value) => { const key = JSON.stringify([value.workspace,value.googleConnection,value.accountId,value.locationId]); if (lockRows.has(key)) { const e = new Error('duplicate'); e.code = 11000; throw e; } const row = { ...value, _id: ids[1] }; lockRows.set(key, row); return row; });
  t.mock.method(ReviewSyncLock, 'findOneAndUpdate', () => ({ lean: async () => null }));
  t.mock.method(ReviewSyncLock, 'deleteOne', async ({ owner }) => { for (const [key,row] of lockRows) if (row.owner === owner) { lockRows.delete(key); return { deletedCount: 1 }; } return { deletedCount: 0 }; });
  t.mock.method(ReviewSyncHistory, 'create', async (value) => { const row = { ...value, _id: new mongoose.Types.ObjectId() }; histories.push(row); return row; });
  t.mock.method(ReviewSyncHistory, 'updateOne', async ({ _id }, update) => { const row = histories.find((item) => String(item._id) === String(_id)); if (row) Object.assign(row, update.$set); return { modifiedCount: row ? 1 : 0 }; });
  t.mock.method(GoogleReview, 'findOne', async ({ reviewId }) => reviews.find((item) => item.reviewId === reviewId) ?? null);
  t.mock.method(GoogleReview, 'create', async (value) => { reviews.push(value); return value; });
  t.mock.method(GoogleReview, 'updateOne', async () => ({ modifiedCount: 1 }));

  let failSecondPage = false; let foreignReview = false; const calls = [];
  const reviewClient = { list: async (token, parent, options) => { calls.push({ token, parent, options }); if (foreignReview) return { reviews: [{ name: 'accounts/foreign/locations/other/reviews/r1', starRating: 'FIVE' }] }; if (failSecondPage && options.pageToken) { const error = new Error('page failed'); error.code = 'ERR_BAD_REQUEST'; error.response = { status: 429, data: { error: { status: 'RESOURCE_EXHAUSTED' } } }; throw error; } return options.pageToken ? { reviews: [], nextPageToken: undefined } : { reviews: [], nextPageToken: 'next' }; } };
  const app = express(); app.use(express.json()); app.use('/api/google', createGoogleRoutes(jwtConfig, { encryptionKey: key }, { refresh: async () => ({ access_token: 'refreshed', expiry_date: Date.now() + 3600000 }) }, undefined, undefined, reviewClient));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => new Promise((resolve) => server.close(resolve)));
  const request = (query) => fetch(`http://127.0.0.1:${server.address().port}/api/google/reviews/sync?businessId=${workspace}&${query}`, { method: 'POST', headers: { Authorization: `Bearer ${signAccessToken(user, jwtConfig)}` } });
  const first = await request(`accountId=acct&locationId=loc&connectionId=${connection}`); assert.equal(first.status, 200, await first.clone().text()); assert.equal(histories[0].status, 'SUCCESS'); assert.equal(histories[0].paginationComplete, true); assert.equal(calls[0].token, 'selected-token'); assert.equal(lockRows.size, 0);
  failSecondPage = true; const partial = await request(`accountId=acct&locationId=loc2&connectionId=${connection}`); assert.equal(partial.status, 502); const partialBody = await partial.json(); assert.equal(partialBody.failureStage, 'google_reviews_list'); assert.equal(partialBody.failurePage, 2); assert.equal(partialBody.providerStatus, 429); assert.equal(partialBody.providerCode, 'RESOURCE_EXHAUSTED'); assert.equal(histories[1].status, 'PARTIAL'); assert.equal(lockRows.size, 0);
  const body = await first.json(); assert.equal(body.diagnosticCode, 'google_zero_reviews'); assert.doesNotMatch(JSON.stringify(body), /token|secret|credential/i);
  foreignReview = true;
  const mismatched = await request(`accountId=acct&locationId=loc&connectionId=${connection}`);
  assert.equal(mismatched.status, 200);
  assert.equal((await mismatched.json()).diagnosticCode, 'review_ids_unparseable');
  assert.deepEqual(reviews, []);
});
