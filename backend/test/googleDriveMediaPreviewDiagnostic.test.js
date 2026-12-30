import assert from 'node:assert/strict';
import test from 'node:test';
import { diagnoseGoogleDriveMediaPreview, DRIVE_SCOPE } from '../scripts/diagnoseGoogleDriveMediaPreview.js';

const query = (value) => ({
  select() { return this; },
  lean: async () => value,
});

function models({ media, connection, legacyCandidate = false }) {
  return {
    mediaModel: { findById: () => query(media) },
    connectionModel: {
      findById: () => query(connection),
      exists: async () => legacyCandidate,
    },
  };
}

const ids = {
  mediaId: '6b20e8daeb03647ac25d64c5',
  workspaceId: '6b08339d82323a1511891929',
  userId: '6b08339d82323a1511891930',
  connectionId: '6b08339d82323a1511891931',
};

test('preview diagnostic reports ownership and credential booleans without token values', async () => {
  const report = await diagnoseGoogleDriveMediaPreview({
    ...ids,
    ...models({
      media: { _id: ids.mediaId, workspace: ids.workspaceId, googleConnection: ids.connectionId },
      connection: {
        _id: ids.connectionId,
        user: ids.userId,
        workspace: ids.workspaceId,
        credentials: { access: 'encrypted-access-secret', refresh: 'encrypted-refresh-secret', scopes: [DRIVE_SCOPE] },
      },
    }),
  });
  assert.equal(report.diagnostic, 'connection_owner_matches');
  assert.equal(report.connection.workspaceMatchesMedia, true);
  assert.equal(report.connection.workspaceMatchesExpected, true);
  assert.equal(report.connection.userMatchesExpected, true);
  assert.deepEqual(report.connection.credentialPresence, {
    hasCredentials: true,
    hasAccessCredential: true,
    hasRefreshCredential: true,
    hasDriveScope: true,
  });
  assert.doesNotMatch(JSON.stringify(report), /encrypted-(access|refresh)-secret/);
});

test('preview diagnostic identifies a missing connection and possible legacy user-id reference', async () => {
  const report = await diagnoseGoogleDriveMediaPreview({
    ...ids,
    ...models({
      media: { _id: ids.mediaId, workspace: ids.workspaceId, googleConnection: ids.userId },
      connection: null,
      legacyCandidate: true,
    }),
  });
  assert.equal(report.connection.exists, false);
  assert.equal(report.legacyReferenceCandidate, true);
  assert.equal(report.diagnostic, 'connection_reference_may_be_user_id');
  assert.equal(report.connection.credentialPresence.hasAccessCredential, false);
});

test('preview diagnostic distinguishes workspace and user ownership mismatches', async () => {
  const report = await diagnoseGoogleDriveMediaPreview({
    ...ids,
    ...models({
      media: { _id: ids.mediaId, workspace: ids.workspaceId, googleConnection: ids.connectionId },
      connection: {
        _id: ids.connectionId,
        user: '6b08339d82323a1511891932',
        workspace: '6b08339d82323a1511891933',
        credentials: { access: 'encrypted-access-secret', refresh: 'encrypted-refresh-secret', scopes: [] },
      },
    }),
  });
  assert.equal(report.diagnostic, 'connection_workspace_mismatch');
  assert.equal(report.connection.workspaceMatchesMedia, false);
  assert.equal(report.connection.userMatchesExpected, false);
});
