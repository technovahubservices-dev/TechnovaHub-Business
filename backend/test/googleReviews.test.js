import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import express from 'express';
import { google } from 'googleapis';
import mongoose from 'mongoose';
import { signAccessToken } from '../config/jwt.js';
import Business from '../models/Business.js';
import GoogleConnection from '../models/GoogleConnection.js';
import User from '../models/User.js';
import createGoogleRoutes from '../routes/googleRoutes.js';
import { googleReviewsClient } from '../services/googleReviewsClient.js';
import { encryptToken } from '../utils/tokenEncryption.js';

const parent = 'accounts/123/locations/456';
const reviewId = 'opaque+ID=';
const name = `${parent}/reviews/${reviewId}`;
const errorFromGoogle = (status, data) => Object.assign(new Error('Private provider data and token'), { response: { status, data } });

test('Google Reviews SDK requests target the v4 location and the reply subresource', async (t) => {
  const transport = Object.getPrototypeOf(new google.auth.OAuth2().transporter);
  const request = t.mock.method(transport, 'request', async () => ({ data: {} }));
  const pagination = { pageSize: 50, pageToken: 'page-two', orderBy: 'rating desc' };
  await googleReviewsClient.list('mock-token', parent, pagination);
  await googleReviewsClient.get('mock-token', parent, reviewId);
  await googleReviewsClient.updateReply('mock-token', parent, reviewId, 'Reply text');
  await googleReviewsClient.deleteReply('mock-token', parent, reviewId);
  const prefix = `https://mybusiness.googleapis.com/v4/${parent}/reviews`;
  const resource = `${prefix}/${encodeURIComponent(reviewId)}`;
  const calls = request.mock.calls.map(({ arguments: [options] }) => options);
  assert.deepEqual(calls.map(({ method, url }) => [method, String(url)]), [
    ['GET', prefix], ['GET', resource], ['PUT', `${resource}/reply`], ['DELETE', `${resource}/reply`],
  ]);
  assert.deepEqual(calls[0].params, pagination);
  assert.deepEqual(calls[2].data, { comment: 'Reply text' });
  assert.equal(calls[3].data, undefined);
  for (const call of calls) {
    assert.equal(new Headers(call.headers).get('authorization'), 'Bearer mock-token');
    assert.equal(call.retry, false);
  }
});

test('review routes enforce tenant and location scope, and expose only Google-confirmed results', async (t) => {
  const key = randomBytes(32);
  const jwtConfig = { secret: randomBytes(32), expiresIn: 300 };
  const user = (role) => ({ _id: new mongoose.Types.ObjectId(), role, isActive: true, name: role, email: `${role}@example.test` });
  const owner = user('business_owner');
  const member = user('team_member');
  const outsider = user('super_admin');
  const businessId = new mongoose.Types.ObjectId();
  const users = [owner, member, outsider];
  const connections = new Map(users.map(({ _id, role }) => [String(_id), {
    _id: new mongoose.Types.ObjectId(), user: _id,
    credentials: {
      access: encryptToken(`access-${role}`, key, `google:${_id}:access`),
      refresh: encryptToken(`refresh-${role}`, key, `google:${_id}:refresh`),
      expiresAt: new Date(Date.now() + 3600_000),
    },
  }]));
  t.mock.method(User.collection, 'findOne', async ({ _id }) => users.find((record) => record._id.equals(_id)) ?? null);
  t.mock.method(Business.collection, 'findOne', async (filter) => {
    if (!businessId.equals(filter._id) || ![owner, member].some(({ _id }) => _id.equals(filter.$or[0].owner))) return null;
    if (filter.googlePostTargets) {
      const target = filter.googlePostTargets.$elemMatch;
      if (target.accountId !== '123' || target.locationId !== '456') return null;
    }
    return { _id: businessId, owner: owner._id };
  });
  const getConnection = ({ user: userId }) => connections.get(String(userId));
  t.mock.method(GoogleConnection.collection, 'findOne', async (filter) => getConnection(filter));
  t.mock.method(GoogleConnection.collection, 'findOneAndUpdate', async (filter) => getConnection(filter));
  t.mock.method(GoogleConnection.collection, 'updateOne', async ({ _id }, update) => {
    const record = [...connections.values()].find((item) => item._id.equals(_id));
    Object.assign(record, update.$set);
    for (const field of Object.keys(update.$unset ?? {})) delete record[field];
    return { matchedCount: 1 };
  });

  const stamp = '2026-10-12T10:00:00Z';
  const record = { name, reviewer: { displayName: 'Customer', profilePhotoUrl: 'https://example.test/customer.jpg' }, starRating: 'FIVE', comment: 'Wonderful', createTime: stamp, updateTime: stamp, internal: 'private' };
  const list = t.mock.fn(async (_token, _parent, { pageToken }) => pageToken ? { totalReviewCount: 2, averageRating: 4 } : {
    reviews: [record, { name: `${parent}/reviews/anonymous`, reviewer: { isAnonymous: true, displayName: 'Private', profilePhotoUrl: 'private' }, starRating: 'THREE' }, { name: 'accounts/123/locations/999/reviews/wrong' }],
    averageRating: 4, totalReviewCount: 2, nextPageToken: 'next-page',
  });
  let currentReply = null;
  const get = t.mock.fn(async () => ({ ...record, reviewReply: currentReply }));
  const updateReply = t.mock.fn(async (_token, _parent, _id, comment) => {
    currentReply = { comment, updateTime: stamp, reviewReplyState: 'PENDING' };
    return currentReply;
  });
  const deleteReply = t.mock.fn(async () => { currentReply = null; });
  const refresh = t.mock.fn(async () => ({ access_token: 'refreshed-mock', expiry_date: Date.now() + 3600_000 }));
  const app = express();
  app.use(express.json());
  app.use('/api/google', createGoogleRoutes(jwtConfig, { encryptionKey: key }, { refresh }, undefined, undefined, { list, get, updateReply, deleteReply }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const replyPath = `/reviews/${encodeURIComponent(reviewId)}/reply`;
  function request(path, { caller = owner, method = 'GET', body, params } = {}) {
    const headers = {};
    if (caller) headers.Authorization = `Bearer ${signAccessToken(caller._id, jwtConfig)}`;
    if (body) headers['Content-Type'] = 'application/json';
    const query = new URLSearchParams({ businessId: String(businessId), accountId: '123', locationId: '456', ...params });
    return fetch(`http://127.0.0.1:${server.address().port}/api/google${path}?${query}`, { method, headers, body: body && JSON.stringify(body) });
  }

  for (const [path, method] of [['/reviews', 'GET'], [replyPath, 'PUT'], [replyPath, 'DELETE']]) {
    assert.equal((await request(path, { method, caller: null })).status, 401);
    assert.equal((await request(path, { method, caller: outsider })).status, 404);
  }
  assert.equal((await request('/reviews', { params: { businessId: 'invalid' } })).status, 400);
  assert.equal((await request('/reviews', { params: { locationId: '999' } })).status, 409);
  assert.equal((await request('/reviews', { params: { accountId: '999' } })).status, 409);
  assert.equal((await request('/reviews', { params: { orderBy: 'comment' } })).status, 400);
  assert.equal((await request('/reviews', { params: { pageSize: 51 } })).status, 400);
  assert.equal(list.mock.callCount(), 0);

  const first = await request('/reviews', { caller: member, params: { pageSize: 50, orderBy: 'rating desc' } });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  const page = await first.json();
  assert.equal(page.reviews.length, 2);
  assert.deepEqual(page.reviews[0], { id: reviewId, reviewer: { ...record.reviewer, isAnonymous: false }, starRating: 5, comment: 'Wonderful', createTime: stamp, updateTime: stamp, reply: null });
  assert.deepEqual(page.reviews[1].reviewer, { displayName: null, profilePhotoUrl: null, isAnonymous: true });
  assert.equal(page.averageRating, 4);
  assert.equal(page.totalReviewCount, 2);
  assert.equal(page.nextPageToken, 'next-page');
  const explicitlySelected = await request('/reviews', { caller: member, params: { connectionId: String(connections.get(String(member._id))._id) } });
  assert.equal(explicitlySelected.status, 200);
  assert.doesNotMatch(await explicitlySelected.text(), /encrypted|refresh-|access-/);
  assert.deepEqual(list.mock.calls[0].arguments, ['access-team_member', parent, { pageSize: 50, pageToken: undefined, orderBy: 'rating desc' }]);
  const next = await request('/reviews', { params: { pageToken: 'next-page' } });
  assert.deepEqual(await next.json(), { reviews: [], averageRating: 4, totalReviewCount: 2, nextPageToken: null });

  for (const comment of ['', '   ', '🙂'.repeat(1025)]) assert.equal((await request(replyPath, { method: 'PUT', body: { comment } })).status, 400);
  assert.equal((await request('/reviews/bad%2Fid/reply', { method: 'PUT', body: { comment: 'hello' } })).status, 400);
  get.mock.mockImplementationOnce(async () => ({ ...record, name: `accounts/123/locations/999/reviews/${reviewId}` }));
  assert.equal((await request(replyPath, { method: 'PUT', body: { comment: 'Hello' } })).status, 404);
  assert.equal((await request(replyPath, { method: 'DELETE' })).status, 404);
  assert.equal(updateReply.mock.callCount(), 0);
  assert.equal(deleteReply.mock.callCount(), 0);

  const created = await request(replyPath, { method: 'PUT', caller: member, body: { comment: '  Thank you!  ' } });
  assert.equal(created.status, 200);
  assert.deepEqual(await created.json(), { reply: { comment: 'Thank you!', updateTime: stamp, state: 'PENDING', policyViolation: null } });
  assert.deepEqual(updateReply.mock.calls[0].arguments, ['access-team_member', parent, reviewId, 'Thank you!']);
  const updated = await request(replyPath, { method: 'PUT', body: { comment: 'Thanks for your visit.' } });
  assert.equal((await updated.json()).reply.comment, 'Thanks for your visit.');
  assert.equal((await request(replyPath, { method: 'DELETE' })).status, 204);
  assert.deepEqual(deleteReply.mock.calls[0].arguments, ['access-business_owner', parent, reviewId]);

  for (const [status, expected] of [[403, 403], [429, 429], [503, 502]]) {
    list.mock.mockImplementationOnce(async () => { throw errorFromGoogle(status); });
    const response = await request('/reviews');
    assert.equal(response.status, expected);
    assert.doesNotMatch(await response.text(), /Private provider|access-business_owner/);
  }
  list.mock.mockImplementationOnce(async () => null);
  assert.equal((await request('/reviews')).status, 502);
  updateReply.mock.mockImplementationOnce(async () => { throw errorFromGoogle(503); });
  const uncertain = await request(replyPath, { method: 'PUT', body: { comment: 'Hello' } });
  assert.equal(uncertain.status, 502);
  assert.equal((await uncertain.json()).code, 'mutation_unconfirmed');

  list.mock.mockImplementationOnce(async () => { throw errorFromGoogle(401); });
  assert.equal((await request('/reviews')).status, 200);
  assert.equal(list.mock.calls.at(-1).arguments[0], 'refreshed-mock');
  assert.deepEqual(refresh.mock.calls[0].arguments, ['refresh-business_owner']);
  connections.get(String(owner._id)).credentials.expiresAt = new Date(Date.now() - 1000);
  refresh.mock.mockImplementationOnce(async () => { throw errorFromGoogle(400, { error: 'invalid_grant' }); });
  const revoked = await request('/reviews');
  assert.equal(revoked.status, 409);
  assert.equal((await revoked.json()).code, 'reauthorization_required');
});
