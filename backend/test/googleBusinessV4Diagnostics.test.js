import assert from 'node:assert/strict';
import { GaxiosError } from 'gaxios';
import { google } from 'googleapis';
import test from 'node:test';
import { googleBusinessV4Request } from '../services/googleBusinessV4Client.js';

test('v4 client attaches sanitized metadata for a review response', async (t) => {
  const transport = Object.getPrototypeOf(new google.auth.OAuth2().transporter);
  t.mock.method(transport, 'request', async () => ({
    status: 200,
    headers: {
      'content-type': 'application/json; charset=UTF-8',
      'x-goog-request-id': 'trace-123',
      authorization: 'Bearer access-token',
      cookie: 'private-cookie',
    },
    data: { reviews: [{ name: 'accounts/a/locations/l/reviews/r', comment: 'private review text' }] },
  }));
  const result = await googleBusinessV4Request('token', 'GET', 'accounts/a/locations/l/reviews', { params: { pageSize: 50 } }, {
    workspace: 'workspace', connectionId: 'connection', accountId: 'account', locationId: 'location',
  });
  const meta = result.__providerMeta;
  assert.equal(meta.status, 200);
  assert.equal(meta.contentType, 'application/json; charset=UTF-8');
  assert.equal(meta.responseType, 'object');
  assert.equal(meta.responseIsNull, false);
  assert.equal(meta.responseIsArray, false);
  assert.deepEqual(meta.topLevelKeys, ['reviews']);
  assert.equal(meta.nestedKeys.length, 0);
  assert.equal(meta.rawBodyByteLength, null);
  assert.equal(meta.serializedResponseByteLength, Buffer.byteLength(JSON.stringify(result)));
  assert.equal(meta.headers['x-goog-request-id'], 'trace-123');
  assert.equal(meta.headers.authorization, undefined);
  assert.equal(meta.headers.cookie, undefined);
  assert.deepEqual(meta.scope, { workspace: 'workspace', connectionId: 'connection', accountId: 'account', locationId: 'location' });
  assert.equal(JSON.stringify(meta).includes('private review text'), false);
});

test('v4 client records empty and explicit-empty response shapes without changing the body', async (t) => {
  const transport = Object.getPrototypeOf(new google.auth.OAuth2().transporter);
  const responses = [
    { status: 200, headers: { 'content-type': 'application/json' }, data: {} },
    { status: 200, headers: {}, data: { reviews: [] } },
  ];
  t.mock.method(transport, 'request', async () => responses.shift());
  const empty = await googleBusinessV4Request('token', 'GET', 'accounts/a/locations/l/reviews');
  const explicit = await googleBusinessV4Request('token', 'GET', 'accounts/a/locations/l/reviews');
  assert.deepEqual(empty, {});
  assert.equal(empty.__providerMeta.topLevelKeys.length, 0);
  assert.deepEqual(explicit.reviews, []);
  assert.equal(explicit.__providerMeta.responseType, 'object');
  assert.deepEqual(explicit.__providerMeta.headers, {});
});

test('v4 client attaches sanitized diagnostics to provider errors', async (t) => {
  const transport = Object.getPrototypeOf(new google.auth.OAuth2().transporter);
  t.mock.method(transport, 'request', async () => {
    throw new GaxiosError('provider failure', {}, {
      status: 503,
      headers: { 'x-request-id': 'request-456', authorization: 'Bearer secret', cookie: 'secret-cookie' },
      data: { error: { status: 'UNAVAILABLE', message: 'private review data' } },
      bodyUsed: true,
    }, null);
  });
  await assert.rejects(
    () => googleBusinessV4Request('token', 'GET', 'accounts/a/locations/l/reviews', {}, { accountId: 'account', locationId: 'location' }),
    (error) => {
      assert.equal(error.googleProviderMeta.status, 503);
      assert.equal(error.googleProviderMeta.headers['x-request-id'], 'request-456');
      assert.equal(error.googleProviderMeta.headers.authorization, undefined);
      assert.equal(error.googleProviderMeta.headers.cookie, undefined);
      assert.equal(JSON.stringify(error.googleProviderMeta).includes('private review data'), false);
      return true;
    },
  );
});
