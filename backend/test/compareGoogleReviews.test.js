import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import { signAccessToken } from '../config/jwt.js';
import { encryptToken } from '../utils/tokenEncryption.js';
import { compareGoogleReviews } from '../scripts/compareGoogleReviews.js';

const target = ['6b10fb953956f5b5c5a5f5f5', '6b10fba08c5956193c65300e', '108760690640838635239', '13626282369474468921'];
const oid = () => new mongoose.Types.ObjectId();
const jwtSecret = 'local-test-secret-long-enough-for-hmac';
const encryptionKey = Buffer.alloc(32, 1);

function fixture() {
  const rows = { businesses: [], users: [], workspacememberships: [], googlelocationlinks: [], googleconnections: [] };
  const [workspace, connectionId, accountId, locationId] = target;
  const actor = oid();
  rows.businesses.push({ _id: workspace, owner: actor });
  rows.users.push({ _id: actor, isActive: true });
  rows.workspacememberships.push({ workspace, user: actor, status: 'active' });
  const accountResource = `accounts/${accountId}`;
  rows.googlelocationlinks.push({ workspace, googleConnection: connectionId, accountResource, locationResource: `${accountResource}/locations/${locationId}`, status: 'linked' });
  rows.googleconnections.push({ _id: connectionId, workspace, user: actor, credentials: {
    access: encryptToken('private-access', encryptionKey, `google:${actor}:access`),
    expiresAt: new Date(Date.now() + 120_000),
  } });
  const session = signAccessToken(actor, { secret: jwtSecret, expiresIn: 60 });
  const db = { collection: (name) => ({
    findOne: async (filter, { projection }) => {
      assert.ok(projection);
      assert.ok(rows[name]);
      return rows[name].find((row) => Object.entries(filter).every(([key, value]) =>
        value?.$ne === true ? row[key] !== true : String(row[key]) === String(value),
      )) ?? null;
    },
  }) };
  return { rows, options: { db, target: target.join(','), session, jwtSecret, encryptionKey } };
}

test('compares exactly two read-only API versions for one authorized target without exposing tokens or provider content', async () => {
  const { options } = fixture();
  const calls = [];
  const result = await compareGoogleReviews({ ...options, request: async (token, request) => {
    calls.push([token, request]);
    const headers = { 'content-type': 'application/json; charset=UTF-8', 'x-goog-request-id': 'req-42', 'x-request-id': token, authorization: token };
    if (calls.length === 1) return { status: 200, headers, data: {} };
    return { status: 200, headers, data: { reviews: [{ comment: 'private-customer-text' }], totalSize: 2, nextPageToken: 'private-cursor' } };
  } });
  assert.deepEqual(calls.map(([token]) => token), ['private-access', 'private-access']);
  assert.deepEqual(calls.map(([, { url }]) => url), [
    `https://mybusiness.googleapis.com/v4/accounts/${target[2]}/locations/${target[3]}/reviews`,
    `https://businessprofilereviews.googleapis.com/v1alpha/locations/${target[3]}/reviews`,
  ]);
  for (const [, request] of calls) {
    assert.equal(request.method, 'GET');
    assert.equal(request.retry, false);
    assert.deepEqual(request.params, { pageSize: 50, orderBy: 'updateTime desc' });
  }
  assert.equal(result.target.responses.v4.emptyObject, true);
  assert.equal(result.target.responses.v4.pageReviewCount, null);
  assert.equal(result.target.responses.v1alpha.pageReviewCount, 1);
  assert.equal(result.target.responses.v1alpha.providerTotal, 2);
  assert.equal(result.target.responses.v1alpha.hasNextPage, true);
  assert.deepEqual(result.target.responses.v1alpha.requestIds, { 'x-goog-request-id': 'req-42' });
  assert.doesNotMatch(JSON.stringify(result), /private-|authorization/i);
});

test('fails before transport for invalid sessions, authorization mismatches and expired credentials', async () => {
  const request = () => assert.fail('authorization failures must not send any provider requests');
  for (const [code, change] of [
    ['invalid_operator_session', ({ options }) => { options.session = 'bad'; }],
    ['workspace_access_denied', ({ rows }) => { rows.businesses[0].owner = oid(); }],
    ['location_link_missing_or_mismatched', ({ rows }) => { rows.googlelocationlinks[0].accountResource = 'accounts/000'; }],
    ['location_link_missing_or_mismatched', ({ rows }) => { rows.googlelocationlinks[0].status = 'unlinked'; }],
    ['connection_unavailable', ({ rows }) => { rows.googleconnections[0].workspace = oid(); }],
    ['fresh_access_token_required', ({ rows }) => { rows.googleconnections[0].credentials.expiresAt = new Date(0); }],
  ]) {
    const input = fixture();
    change(input);
    await assert.rejects(compareGoogleReviews({ ...input.options, request }), { diagnosticCode: code });
  }
});

test('rejects more than one target argument', async () => {
  const { options } = fixture();
  await assert.rejects(compareGoogleReviews({ ...options, target: `${options.target},unexpected` }), { diagnosticCode: 'invalid_target' });
});
