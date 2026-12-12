import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import { signAccessToken } from '../config/jwt.js';
import { encryptToken } from '../utils/tokenEncryption.js';
import { inspectGoogleLocation } from '../scripts/inspectGoogleLocation.js';

const workspace = '6b10fb953956f5b5c5f5f5f5';
const connection = '6b10fba08c5956193c65300e';
const account = '108760690640838635239';
const location = '13626282369474468921';
const target = `${workspace},${connection},${account},${location}`;
const actor = new mongoose.Types.ObjectId();
const key = Buffer.alloc(32, 7);
const jwtSecret = 'x'.repeat(32);
const session = signAccessToken(actor, { secret: jwtSecret, expiresIn: 60 });

function query(value) {
  return { findOne: async () => value };
}

function db({ link = {}, connectionRow = {} } = {}) {
  const values = {
    businesses: { _id: 1 },
    users: { _id: 1 },
    workspacememberships: { _id: 1 },
    googlelocationlinks: link,
    googleconnections: connectionRow,
  };
  return { collection: (name) => query(values[name]) };
}

test('lists the account and returns the exact business identity without exposing credentials', async (t) => {
  const calls = [];
  const profile = { locations: async (token, pagination, accountId) => {
    calls.push({ token, pagination, accountId });
    return { locations: [{ name: `accounts/${account}/locations/${location}`, title: 'Example Store', storefrontAddress: { addressLines: ['1 Main Street'], locality: 'Pune', administrativeArea: 'MH', postalCode: '411001', regionCode: 'IN' } }] };
  } };
  const result = await inspectGoogleLocation({ db: db({
    link: { status: 'linked' },
    connectionRow: { workspace, user: actor, credentials: { access: encryptToken('token', key, `google:${actor}:access`), expiresAt: new Date(Date.now() + 60_000) } },
  }), target, session, jwtSecret, encryptionKey: key, profile });
  assert.equal(result.businessName, 'Example Store');
  assert.equal(result.address, '1 Main Street, Pune, MH 411001, IN');
  assert.equal(result.locationResource, `accounts/${account}/locations/${location}`);
  assert.equal(result.accessible, true);
  assert.equal(result.accountLocationMatch, true);
  assert.equal(result.verificationStatus, null);
  assert.deepEqual(calls, [{ token: 'token', pagination: { pageSize: 100 }, accountId: account }]);
  assert.equal(JSON.stringify(result).includes('encrypted'), false);
});

test('follows directory pagination and reports an exact location only when it is present', async (t) => {
  let page = 0;
  const profile = { locations: async (_token, pagination) => {
    page += 1;
    return page === 1 ? { locations: [{ name: 'locations/other', title: 'Other' }], nextPageToken: 'next' } : { locations: [{ name: `locations/${location}`, title: 'Paged Store' }] };
  } };
  const result = await inspectGoogleLocation({ db: db({
    link: { status: 'linked' },
    connectionRow: { workspace, user: actor, credentials: { access: encryptToken('token', key, `google:${actor}:access`), expiresAt: new Date(Date.now() + 60_000) } },
  }), target, session, jwtSecret, encryptionKey: key, profile });
  assert.equal(result.businessName, 'Paged Store');
  assert.equal(result.diagnostics.pagesFetched, 2);
});

test('reports a missing location without treating it as accessible', async (t) => {
  const profile = { locations: async () => ({ locations: [], nextPageToken: null }) };
  const result = await inspectGoogleLocation({ db: db({
    link: { status: 'linked' },
    connectionRow: { workspace, user: actor, credentials: { access: encryptToken('token', key, `google:${actor}:access`), expiresAt: new Date(Date.now() + 60_000) } },
  }), target, session, jwtSecret, encryptionKey: key, profile });
  assert.equal(result.diagnosticCode, 'location_not_found_in_account');
  assert.equal(result.accessible, false);
  assert.equal(result.businessName, undefined);
});

test('sanitizes provider failures', async (t) => {
  const profile = { locations: async () => { throw { response: { status: 403, data: { error: { status: 'PERMISSION_DENIED', message: 'secret review content' } } } }; } };
  await assert.rejects(() => inspectGoogleLocation({ db: db({
    link: { status: 'linked' },
    connectionRow: { workspace, user: actor, credentials: { access: encryptToken('token', key, `google:${actor}:access`), expiresAt: new Date(Date.now() + 60_000) } },
  }), target, session, jwtSecret, encryptionKey: key, profile }), (error) => {
    assert.equal(error.diagnosticCode, 'google_directory_request_failed');
    assert.deepEqual(error.details, { httpStatus: 403, providerCode: 'PERMISSION_DENIED', message: 'Google denied access to the Business Profile directory.' });
    return true;
  });
});

test('rejects the truncated workspace identifier from the request instead of guessing', async () => {
  await assert.rejects(() => inspectGoogleLocation({
    db: db(),
    target: '6b10fb953956f5b5c5f5f5,6b10fba08c5956193c65300e,108760690640838635239,13626282369474468921',
    session,
    jwtSecret,
    encryptionKey: key,
  }), { diagnosticCode: 'invalid_target' });
});

