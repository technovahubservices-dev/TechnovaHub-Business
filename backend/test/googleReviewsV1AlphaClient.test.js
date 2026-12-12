import assert from 'node:assert/strict';
import test from 'node:test';
import { google } from 'googleapis';
import { googleReviewsV1AlphaClient as client } from '../services/googleReviewsV1AlphaClient.js';

const linkedParent = 'accounts/108760690640838635239/locations/13626282369474468921';
const endpoint = 'https://businessprofilereviews.googleapis.com/v1alpha/locations/13626282369474468921/reviews';
const review = { name: 'locations/13626282369474468921/reviews/review-1', reviewId: 'review-1', starRating: 5 };
const transport = () => Object.getPrototypeOf(new google.auth.OAuth2().transporter);

test('v1alpha list and get use location-only resources and preserve rating-only reviews, cursors and moderation', async (t) => {
  const withReply = { ...review, reviewReply: { comment: 'Thanks.', reviewReplyState: 'PENDING' } };
  const pages = [
    { reviews: [review], totalSize: 2, nextPageToken: 'opaque/+=' },
    { reviews: [{ ...review, name: review.name.replace('review-1', 'review-2'), reviewId: 'review-2' }], totalSize: 2 },
    withReply,
  ];
  const request = t.mock.method(transport(), 'request', async () => ({ data: pages.shift() }));
  const first = await client.list('fixture', linkedParent);
  assert.deepEqual(first.reviews, [review]);
  const second = await client.list('fixture', linkedParent, { pageToken: first.nextPageToken });
  assert.equal(second.reviews[0].reviewId, 'review-2');
  assert.equal(second.nextPageToken, undefined);
  assert.deepEqual(await client.get('fixture', linkedParent, 'review-1'), withReply);

  const calls = request.mock.calls.map(({ arguments: [options] }) => options);
  assert.deepEqual(calls.map(({ url }) => url), [endpoint, endpoint, `${endpoint}/review-1`]);
  assert.deepEqual(calls[0].params, { pageSize: 50, orderBy: 'updateTime desc' });
  assert.equal(calls[1].params.pageToken, 'opaque/+=');
  assert.ok(calls.every(({ method, retry, data }) => method === 'GET' && retry === false && data === undefined));
});

test('v1alpha accepts explicit empty pages and rejects ambiguous, malformed or mis-scoped responses', async (t) => {
  const responses = [
    { totalSize: 0 }, { reviews: [] }, {}, '', { reviews: null }, { totalSize: 1 },
    { reviews: [{ ...review, name: 'locations/other/reviews/review-1' }] },
    { reviews: [{ ...review, starRating: 'FIVE' }] },
    { reviews: [{ ...review, reviewId: 'different' }] },
    { ...review, name: review.name.replace('review-1', 'other') },
  ];
  t.mock.method(transport(), 'request', async () => ({ data: responses.shift() }));
  assert.deepEqual(await client.list('fixture', linkedParent), { totalSize: 0 });
  assert.deepEqual(await client.list('fixture', linkedParent), { reviews: [] });
  while (responses.length > 1) {
    await assert.rejects(client.list('fixture', linkedParent), { code: 'unexpected_response_shape' });
  }
  await assert.rejects(client.get('fixture', linkedParent, 'review-1'), { code: 'unexpected_response_shape' });
});

test('v1alpha rejects invalid request identities before transport and propagates provider errors', async (t) => {
  const denied = Object.assign(new Error('provider denied the request'), {
    response: { status: 403, config: {}, data: { error: { status: 'PERMISSION_DENIED' } } },
  });
  const request = t.mock.method(transport(), 'request', async () => { throw denied; });
  await assert.rejects(client.list('fixture', 'locations/13626282369474468921'), TypeError);
  await assert.rejects(client.list('fixture', linkedParent, { pageSize: 51 }), TypeError);
  await assert.rejects(client.get('fixture', linkedParent, '../different'), TypeError);
  assert.equal(request.mock.callCount(), 0);
  await assert.rejects(client.list('fixture', linkedParent), (error) => error === denied);
  assert.equal(request.mock.callCount(), 1);
});
