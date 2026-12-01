import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import GoogleReview from '../models/GoogleReview.js';
import { createGoogleReviewSyncOneController } from '../controllers/googleReviewSyncController.js';

const workspace = '507f1f77bcf86cd799439401';
const chain = (value) => ({ select: () => ({ lean: async () => value }), lean: async () => value });
const response = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } });

test('sync-one validates the linked location and upserts only the selected review', async (t) => {
  const ready = mongoose.connection.readyState; mongoose.connection.readyState = 0;
  t.after(() => { mongoose.connection.readyState = ready; });
  t.mock.method(GoogleLocationLink, 'findOne', () => chain({ _id: 'link' }));
  t.mock.method(GoogleReview, 'findOneAndUpdate', () => chain({ _id: 'mongo-review-id' }));
  const calls = [];
  const connection = { withAccessToken: async (_user, operation) => ({ data: await operation('safe-access-token') }) };
  const controller = createGoogleReviewSyncOneController(connection, { get: async (token, parent, id) => { calls.push({ token, parent, id }); return { name: `${parent}/reviews/${id}`, reviewer: { displayName: 'Reviewer' }, starRating: 'FIVE', comment: 'Great', createTime: '2026-06-18T00:00:00Z' }; } });
  const res = response();
  await controller({ user: { _id: 'user' }, tenant: { businessId: workspace }, query: { accountId: 'acct', locationId: 'loc', reviewId: 'google-review', connectionId: 'connection' } }, res);
  assert.equal(res.statusCode, 200); assert.equal(res.body.review._id, 'mongo-review-id');
  assert.deepEqual(calls[0], { token: 'safe-access-token', parent: 'accounts/acct/locations/loc', id: 'google-review' });
});

test('sync-one rejects an unlinked location and sanitizes provider failures', async (t) => {
  const ready = mongoose.connection.readyState; mongoose.connection.readyState = 0;
  t.after(() => { mongoose.connection.readyState = ready; });
  t.mock.method(GoogleLocationLink, 'findOne', () => chain(null));
  const controller = createGoogleReviewSyncOneController({ withAccessToken: async () => { throw new Error('must not call'); } }, { get: async () => ({}) });
  const res = response();
  await controller({ user: { _id: 'user' }, tenant: { businessId: workspace }, query: { accountId: 'acct', locationId: 'loc', reviewId: 'google-review' } }, res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'connection_location_mismatch');
});

test('sync-one handles missing reviews and provider failures without writes', async (t) => {
  const ready = mongoose.connection.readyState; mongoose.connection.readyState = 0;
  t.after(() => { mongoose.connection.readyState = ready; });
  t.mock.method(GoogleLocationLink, 'findOne', () => chain({ _id: 'link' }));
  let mode = 'missing'; let providerStatus = 503; let providerCode = 'UNAVAILABLE';
  const connection = { withAccessToken: async (_user, operation) => { try { return { data: await operation('safe-access-token') }; } catch (error) { return { providerError: error }; } } };
  const controller = createGoogleReviewSyncOneController(connection, { get: async () => { if (mode === 'provider') { const error = new Error('provider'); error.code = 'ERR_BAD_REQUEST'; error.response = { status: providerStatus, data: { error: { code: providerStatus, status: providerCode } } }; throw error; } return { name: 'accounts/acct/locations/loc/reviews/other' }; } });
  let res = response();
  await controller({ user: { _id: 'user' }, tenant: { businessId: workspace }, query: { accountId: 'acct', locationId: 'loc', reviewId: 'google-review' } }, res);
  assert.equal(res.statusCode, 404); assert.equal(res.body.code, 'review_not_found');
  mode = 'provider';
  for (const expected of [[403, 'PERMISSION_DENIED'], [404, 'NOT_FOUND'], [429, 'RESOURCE_EXHAUSTED']]) {
    [providerStatus, providerCode] = expected; res = response();
    await controller({ user: { _id: 'user' }, tenant: { businessId: workspace }, query: { accountId: 'acct', locationId: 'loc', reviewId: 'google-review' } }, res);
    assert.equal(res.statusCode, 502); assert.equal(res.body.code, 'provider_failed'); assert.equal(res.body.providerStatus, expected[0]); assert.equal(res.body.providerCode, expected[1]);
  }
});

test('sync-one normalizes wrapped Gaxios-style provider errors', async (t) => {
  const ready = mongoose.connection.readyState; mongoose.connection.readyState = 0;
  t.after(() => { mongoose.connection.readyState = ready; });
  t.mock.method(GoogleLocationLink, 'findOne', () => chain({ _id: 'link' }));
  const connection = { withAccessToken: async (_user, operation) => { try { return { data: await operation('safe-access-token') }; } catch (error) { return { providerError: error }; } } };
  const controller = createGoogleReviewSyncOneController(connection, { get: async () => { const error = new Error('provider'); error.cause = { response: { status: '403', data: { error: { code: 403, status: 'PERMISSION_DENIED' } } } }; throw error; } });
  const res = response();
  await controller({ user: { _id: 'user' }, tenant: { businessId: workspace }, query: { accountId: 'acct', locationId: 'loc', reviewId: 'google-review' } }, res);
  assert.equal(res.statusCode, 502); assert.equal(res.body.providerStatus, 403); assert.equal(res.body.providerCode, 'PERMISSION_DENIED');
});

test('sync-one safely handles pre-response network errors', async (t) => {
  const ready = mongoose.connection.readyState; mongoose.connection.readyState = 0;
  t.after(() => { mongoose.connection.readyState = ready; });
  t.mock.method(GoogleLocationLink, 'findOne', () => chain({ _id: 'link' }));
  const connection = { withAccessToken: async (_user, operation) => { try { return { data: await operation('safe-access-token') }; } catch (error) { return { providerError: error }; } } };
  const controller = createGoogleReviewSyncOneController(connection, { get: async () => { throw Object.assign(new Error('connect ETIMEDOUT https://mybusiness.googleapis.com/v4/?access_token=secret'), { name: 'GaxiosError', code: 'ETIMEDOUT' }); } });
  const res = response();
  await controller({ user: { _id: 'user' }, tenant: { businessId: workspace }, query: { accountId: 'acct', locationId: 'loc', reviewId: 'google-review' } }, res);
  assert.equal(res.statusCode, 502); assert.equal(res.body.providerStatus, undefined); assert.equal(res.body.providerCode, 'ETIMEDOUT');
  assert.doesNotMatch(JSON.stringify(res.body), /secret|access_token|https?:/i);
});
