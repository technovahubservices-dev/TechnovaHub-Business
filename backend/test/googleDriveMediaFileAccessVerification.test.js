import assert from 'node:assert/strict';
import test from 'node:test';
import { encryptToken } from '../utils/tokenEncryption.js';
import { GOOGLE_DRIVE_SCOPE } from '../services/googleOAuthClient.js';
import { verifyGoogleDriveMediaFileAccess } from '../scripts/verifyGoogleDriveMediaFileAccess.js';

const ids = {
  workspaceId: '6b08339d82323a1511891929',
  oldConnectionId: '6b20e2055841f44919f606fd',
  replacementConnectionId: '6b228846f7aedb4786fcdc53',
  userId: '6b08339b82323a1511891928',
};
const key = Buffer.alloc(32, 7);
const accessToken = 'access-token-used-only-by-the-mock';

function makeDb(media, connection) {
  const calls = [];
  const db = {
    calls,
    collection(name) {
      return {
        find(filter, options) {
          calls.push({ operation: 'find', name, filter, options });
          return {
            sort() { return this; },
            toArray: async () => media,
          };
        },
        findOne: async (filter, options) => {
          calls.push({ operation: 'findOne', name, filter, options });
          return connection;
        },
      };
    },
  };
  return db;
}

function makeMedia(overrides = {}) {
  return {
    _id: '6b20e8daeb03647ac25d64c5',
    driveFileId: 'drive-file-1',
    filename: 'WhatsApp Image 2026-11-26.jpeg',
    mimeType: 'image/jpeg',
    folderId: 'folder-1',
    ...overrides,
  };
}

function makeConnection(overrides = {}) {
  return {
    user: ids.userId,
    credentials: {
      access: encryptToken(accessToken, key, `google:${ids.userId}:access`),
      expiresAt: new Date('2027-01-01T00:00:00.000Z'),
      scopes: [GOOGLE_DRIVE_SCOPE],
    },
    ...overrides,
  };
}

function makeDrive(responseOrError, calls) {
  return {
    files: {
      get: async (params) => {
        calls.push(params);
        if (responseOrError instanceof Error) throw responseOrError;
        return { data: responseOrError };
      },
    },
  };
}

function metadata(overrides = {}) {
  return {
    id: 'drive-file-1',
    name: 'WhatsApp Image 2026-11-26.jpeg',
    mimeType: 'image/jpeg',
    size: '1234',
    trashed: false,
    parents: ['folder-1'],
    ...overrides,
  };
}

function run({ media = [makeMedia()], connection = makeConnection(), driveResponse = metadata(), now = () => new Date('2026-12-28T00:00:00.000Z').getTime(), expectedCount = 1 } = {}) {
  const driveCalls = [];
  const db = makeDb(media, connection);
  return verifyGoogleDriveMediaFileAccess({
    db,
    ...ids,
    encryptionKey: key,
    expectedCount,
    now,
    driveFactory: (token) => {
      assert.equal(token, accessToken);
      return makeDrive(driveResponse, driveCalls);
    },
  }).then((report) => ({ report, db, driveCalls }));
}

test('uses strict workspace/connection filters and performs a metadata-only GET', async () => {
  const { report, db, driveCalls } = await run();
  assert.equal(report.results[0].result, 'accessible');
  assert.deepEqual(driveCalls, [{ fileId: 'drive-file-1', fields: 'id,name,mimeType,size,trashed,parents' }]);
  assert.deepEqual(db.calls[0].filter, {
    workspace: new db.calls[0].filter.workspace.constructor(ids.workspaceId),
    googleConnection: new db.calls[0].filter.googleConnection.constructor(ids.oldConnectionId),
  });
  assert.equal(db.calls[1].filter.workspace.toString(), ids.workspaceId);
  assert.equal(db.calls[1].filter._id.toString(), ids.replacementConnectionId);
  assert.equal(db.calls[1].options.projection['credentials.refresh'], undefined);
  assert.equal(db.calls[1].options.projection['credentials.access'], 1);
  assert.doesNotMatch(JSON.stringify(report), /access-token-used-only-by-the-mock/);
});

test('maps not found, forbidden and trashed responses without exposing provider data', async (t) => {
  for (const [name, status, expected] of [['not found', 404, 'not_found'], ['forbidden', 403, 'forbidden']]) {
    await t.test(name, async () => {
      const error = Object.assign(new Error('provider details must not be reported'), { response: { status } });
      const { report } = await run({ driveResponse: error });
      assert.equal(report.results[0].result, expected);
      assert.doesNotMatch(JSON.stringify(report), /provider details/);
    });
  }
  const { report } = await run({ driveResponse: metadata({ trashed: true }) });
  assert.equal(report.results[0].result, 'trashed');
});

test('detects MIME, filename and parent metadata mismatches', async (t) => {
  for (const [name, override, expected] of [
    ['MIME mismatch', { mimeType: 'image/png' }, 'mime_mismatch'],
    ['filename mismatch', { name: 'other.jpeg' }, 'error'],
    ['parent mismatch', { parents: ['other-folder'] }, 'error'],
  ]) {
    await t.test(name, async () => {
      const { report } = await run({ driveResponse: metadata(override) });
      assert.equal(report.results[0].result, expected);
    });
  }
});

test('reports an expired access token and makes no Drive request', async () => {
  const { report, driveCalls } = await run({
    media: [makeMedia(), makeMedia({ _id: '6b20e8daeb03647ac25d64c6', driveFileId: 'drive-file-2' })],
    expectedCount: 2,
    connection: makeConnection({ credentials: { access: 'not-used', expiresAt: new Date('2026-12-27T00:00:00.000Z'), scopes: [GOOGLE_DRIVE_SCOPE] } }),
  });
  assert.equal(report.preflight, 'token_expired');
  assert.deepEqual(report.results.map((item) => item.result), ['token_expired', 'token_expired']);
  assert.equal(driveCalls.length, 0);
});

test('stops after a Google 401 and marks remaining records token_expired', async () => {
  const error = Object.assign(new Error('expired'), { response: { status: 401 } });
  const { report, driveCalls } = await run({
    media: [makeMedia(), makeMedia({ _id: '6b20e8daeb03647ac25d64c6', driveFileId: 'drive-file-2' })],
    expectedCount: 2,
    driveResponse: error,
  });
  assert.equal(report.stopped, true);
  assert.deepEqual(report.results.map((item) => item.result), ['token_expired', 'token_expired']);
  assert.equal(driveCalls.length, 1);
});

test('does not refresh or persist credentials when the access credential is unavailable', async () => {
  const { report, db, driveCalls } = await run({
    connection: makeConnection({ credentials: { refresh: 'refresh-must-not-be-used', expiresAt: new Date('2027-01-01T00:00:00.000Z'), scopes: [GOOGLE_DRIVE_SCOPE] } }),
  });
  assert.equal(report.preflight, 'replacement_access_credential_missing');
  assert.equal(report.results[0].result, 'error');
  assert.equal(driveCalls.length, 0);
  assert.equal(db.calls.filter((call) => call.operation !== 'find' && call.operation !== 'findOne').length, 0);
  assert.doesNotMatch(JSON.stringify(report), /refresh-must-not-be-used/);
});

