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
import { googleLocalPostsClient } from '../services/googleLocalPostsClient.js';
import { encryptToken } from '../utils/tokenEncryption.js';

const parent = 'accounts/123/locations/456';
const name = `${parent}/localPosts/789`;
const standard = { confirmed: true, topicType: 'STANDARD', summary: 'Visit our store.', media: ['https://example.test/photo.jpg'], callToAction: { actionType: 'CALL' } };
const event = { title: 'Open house', start: '2027-01-10T10:30', end: '2027-01-10T12:00' };
const providerError = (status) => Object.assign(new Error('Sensitive upstream details'), { response: { status } });

test('Google local posts adapter uses v4 endpoints, credentials and an explicit update mask', async (t) => {
  const transport = Object.getPrototypeOf(new google.auth.OAuth2().transporter);
  const request = t.mock.method(transport, 'request', async () => ({ data: {} }));
  await googleLocalPostsClient.list('test-access', parent, { pageSize: 10, pageToken: 'next' });
  await googleLocalPostsClient.create('test-access', parent, { summary: 'Update' });
  await googleLocalPostsClient.get('test-access', name);
  await googleLocalPostsClient.update('test-access', name, { summary: 'Edited' }, 'summary');
  await googleLocalPostsClient.remove('test-access', name);
  const endpoint = 'https://mybusiness.googleapis.com/v4/';
  const calls = request.mock.calls.map(({ arguments: [options] }) => options);
  assert.deepEqual(calls.map(({ method, url }) => [method, String(url)]), [
    ['GET', `${endpoint}${parent}/localPosts`], ['POST', `${endpoint}${parent}/localPosts`],
    ['GET', `${endpoint}${name}`], ['PATCH', `${endpoint}${name}`], ['DELETE', `${endpoint}${name}`],
  ]);
  assert.equal(calls[3].params.updateMask, 'summary');
  for (const options of calls) {
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer test-access');
    assert.equal(options.retry, false);
  }
});

test('post routes enforce tenant membership, Google location access, and explicit consent', async (t) => {
  const key = randomBytes(32);
  const jwtConfig = { secret: randomBytes(32), expiresIn: 300 };
  const makeUser = (role) => ({ _id: new mongoose.Types.ObjectId(), name: role, email: `${role}@example.test`, isActive: true, role });
  const owner = makeUser('business_owner');
  const member = makeUser('team_member');
  const outsider = makeUser('super_admin');
  const users = [owner, member, outsider];
  const business = { _id: new mongoose.Types.ObjectId(), owner: owner._id, businessName: 'Test business', googlePostTargets: [] };
  const records = new Map(users.map((user) => [String(user._id), {
    _id: new mongoose.Types.ObjectId(), user: user._id,
    credentials: {
      access: encryptToken(`access-${user.role}`, key, `google:${user._id}:access`),
      refresh: encryptToken(`refresh-${user.role}`, key, `google:${user._id}:refresh`),
      expiresAt: new Date(Date.now() + 3600_000),
    },
  }]));

  const belongs = (filter) => [owner, member].some(({ _id }) => _id.equals(filter.$or[0].owner));
  t.mock.method(User.collection, 'findOne', async ({ _id }) => users.find((user) => user._id.equals(_id)) ?? null);
  t.mock.method(Business.collection, 'find', (filter) => ({ toArray: async () => belongs(filter) ? [business] : [] }));
  t.mock.method(Business.collection, 'findOne', async (filter) => {
    if (!business._id.equals(filter._id) || !belongs(filter)) return null;
    const target = filter.googlePostTargets?.$elemMatch;
    if (target && !business.googlePostTargets.some((linked) => linked.accountId === target.accountId && linked.locationId === target.locationId)) return null;
    return business;
  });
  t.mock.method(Business.collection, 'updateOne', async (filter, changes) => {
    assert.ok(owner._id.equals(filter.owner));
    business.googlePostTargets.push(changes.$addToSet.googlePostTargets);
    return { matchedCount: 1 };
  });
  t.mock.method(GoogleConnection.collection, 'findOne', async ({ user }) => records.get(String(user)));
  t.mock.method(GoogleConnection.collection, 'findOneAndUpdate', async ({ user }) => records.get(String(user)));
  t.mock.method(GoogleConnection.collection, 'updateOne', async ({ _id }, change) => {
    const record = [...records.values()].find((item) => item._id.equals(_id));
    if (change.$set) Object.assign(record, change.$set);
    for (const item of Object.keys(change.$unset ?? {})) delete record[item];
    return { matchedCount: 1 };
  });

  const locations = t.mock.fn(async (_access, { pageToken }) => pageToken
    ? { locations: [{ name: 'locations/456' }] } : { nextPageToken: 'page-two' });
  const refresh = t.mock.fn(async () => ({ access_token: 'refreshed-access', expiry_date: Date.now() + 3600_000 }));
  const list = t.mock.fn(async (_access, _parent, { pageToken }) => pageToken ? {} : {
    localPosts: [{ name, ...standard, state: 'REJECTED', privateField: 'hidden' }], nextPageToken: 'next-post',
  });
  const create = t.mock.fn(async (_access, _parent, data) => ({ ...data, name, state: 'PROCESSING' }));
  const get = t.mock.fn(async () => ({ name, topicType: 'STANDARD' }));
  const update = t.mock.fn(async (_access, _name, data) => ({ ...data, topicType: 'STANDARD', name, state: 'LIVE' }));
  const remove = t.mock.fn(async () => {});
  const app = express();
  app.use(express.json());
  app.use('/api/google', createGoogleRoutes(jwtConfig, { encryptionKey: key }, { refresh }, { locations }, { list, create, get, update, remove }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const prefix = `/businesses/${business._id}/${parent}`;
  function request(path, { user, method = 'GET', body } = {}) {
    const headers = {};
    if (user) headers.Authorization = `Bearer ${signAccessToken(user._id, jwtConfig)}`;
    if (body) headers['Content-Type'] = 'application/json';
    return fetch(`http://127.0.0.1:${server.address().port}/api/google${path}`, { method, headers, body: body && JSON.stringify(body) });
  }

  assert.equal((await request(`${prefix}/posts`)).status, 401);
  assert.equal((await request(`${prefix}/posts`, { user: outsider })).status, 404);
  assert.equal((await request(`${prefix}/link`, { user: member, method: 'PUT' })).status, 403);
  assert.equal((await request(`${prefix}/posts`, { user: owner })).status, 409);
  assert.equal(list.mock.callCount(), 0);
  assert.deepEqual((await (await request('/businesses', { user: member })).json()).businesses, [{ id: String(business._id), name: business.businessName, isOwner: false }]);
  assert.equal((await request(`${prefix.replace('/456', '/999')}/link`, { user: owner, method: 'PUT' })).status, 404);
  const ownerConnectionId = String(records.get(String(owner._id))._id);
  assert.equal((await request(`${prefix}/link?connectionId=${ownerConnectionId}`, { user: owner, method: 'PUT' })).status, 204);
  assert.deepEqual(locations.mock.calls.slice(-2).map(({ arguments: args }) => args), [
    ['access-business_owner', { pageSize: 100, pageToken: undefined }, '123'], ['access-business_owner', { pageSize: 100, pageToken: 'page-two' }, '123'],
  ]);

  const listing = await request(`${prefix}/posts?pageSize=10`, { user: member });
  const body = await listing.json();
  assert.equal(listing.status, 200);
  assert.equal(body.posts[0].state, 'REJECTED');
  assert.equal(body.posts[0].privateField, undefined);
  assert.equal(body.nextPageToken, 'next-post');
  assert.equal(list.mock.calls[0].arguments[0], 'access-team_member');
  assert.deepEqual(await (await request(`${prefix}/posts?pageToken=next-post`, { user: owner })).json(), { posts: [], nextPageToken: null });

  for (const body of [{ ...standard, confirmed: false }, { ...standard, scheduledTime: '2027-01-01' }, { ...standard, callToAction: { actionType: 'CALL', url: 'https://example.test' } }, { ...standard, topicType: 'EVENT', event: { ...event, end: event.start } }]) {
    assert.equal((await request(`${prefix}/posts`, { user: owner, method: 'POST', body })).status, 400);
  }
  assert.equal(create.mock.callCount(), 0);
  const created = await request(`${prefix}/posts`, { user: owner, method: 'POST', body: standard });
  assert.equal(created.status, 201);
  assert.equal((await created.json()).post.state, 'PROCESSING');
  assert.deepEqual(create.mock.calls[0].arguments[2], { topicType: 'STANDARD', languageCode: 'en', summary: standard.summary, media: [{ mediaFormat: 'PHOTO', sourceUrl: standard.media[0] }], callToAction: { actionType: 'CALL' } });

  const eventPost = { confirmed: true, topicType: 'EVENT', event, summary: 'Visit us for the event.' };
  assert.equal((await request(`${prefix}/posts`, { user: owner, method: 'POST', body: eventPost })).status, 201);
  assert.deepEqual(create.mock.calls[1].arguments[2].event.schedule.startTime, { hours: 10, minutes: 30 });
  const offerPost = { ...eventPost, topicType: 'OFFER', event: { title: 'Sale', start: '2027-01-10', end: '2027-01-10' }, offer: { couponCode: 'OFFER' } };
  assert.equal((await request(`${prefix}/posts`, { user: owner, method: 'POST', body: offerPost })).status, 201);
  assert.equal(create.mock.calls[2].arguments[2].offer.couponCode, 'OFFER');
  assert.equal(create.mock.calls[2].arguments[2].callToAction, undefined);

  const edit = await request(`${prefix}/posts/789`, { user: member, method: 'PATCH', body: { ...standard, callToAction: null } });
  assert.equal(edit.status, 200);
  assert.equal((await edit.json()).post.state, 'LIVE');
  assert.equal(update.mock.calls[0].arguments[3], 'summary,media,callToAction');
  assert.equal(update.mock.calls[0].arguments[2].topicType, undefined);
  assert.equal((await request(`${prefix}/posts/789`, { user: member, method: 'PATCH', body: offerPost })).status, 422);
  assert.equal((await request(`${prefix}/posts/789`, { user: member, method: 'DELETE' })).status, 400);
  assert.equal((await request(`${prefix}/posts/789`, { user: member, method: 'DELETE', body: { confirmed: true } })).status, 204);
  assert.equal(remove.mock.callCount(), 1);

  create.mock.mockImplementationOnce(async () => { throw providerError(400); });
  assert.equal((await request(`${prefix}/posts`, { user: owner, method: 'POST', body: standard })).status, 422);
  create.mock.mockImplementationOnce(async () => { throw providerError(503); });
  const unconfirmed = await request(`${prefix}/posts`, { user: owner, method: 'POST', body: standard });
  assert.equal(unconfirmed.status, 502);
  const errorText = await unconfirmed.text();
  assert.match(errorText, /mutation_unconfirmed/);
  assert.doesNotMatch(errorText, /Sensitive upstream details|access-business_owner/);

  records.get(String(owner._id)).credentials.expiresAt = new Date(Date.now() - 1000);
  assert.equal((await request(`${prefix}/posts`, { user: owner })).status, 200);
  assert.deepEqual(refresh.mock.calls[0].arguments, ['refresh-business_owner']);
  assert.equal(list.mock.calls.at(-1).arguments[0], 'refreshed-access');
  records.get(String(owner._id)).credentials.expiresAt = new Date(Date.now() - 1000);
  refresh.mock.mockImplementationOnce(async () => { throw { response: { data: { error: 'invalid_grant' } } }; });
  const revoked = await request(`${prefix}/posts`, { user: owner });
  assert.equal(revoked.status, 409);
  assert.equal((await revoked.json()).code, 'reauthorization_required');
});
