import assert from 'node:assert/strict';
import test from 'node:test';
import { applyGoogleDriveMediaConnectionMigration, planGoogleDriveMediaConnectionMigration } from '../scripts/migrateGoogleDriveMediaConnectionReferences.js';

const ids = {
  workspaceId: '6b08339d82323a1511891929',
  oldConnectionId: '6b20e2055841f44919f606fd',
  replacementConnectionId: '6b228846f7aedb4786fcdc53',
};
const mediaIds = Array.from({ length: 10 }, (_, index) => `6b20e8daeb03647ac25d64${String(index + 1).padStart(2, '0')}`);

function objectId(value) {
  return { toString: () => value };
}

function matches(actual, expected) {
  return Object.entries(expected).every(([key, value]) => {
    if (value && typeof value === 'object' && '$exists' in value) return Boolean(actual?.[key]) === value.$exists;
    return String(actual?.[key]) === String(value);
  });
}

function mediaRecord(mediaId, overrides = {}) {
  return {
    _id: objectId(mediaId),
    workspace: objectId(ids.workspaceId),
    googleConnection: objectId(ids.oldConnectionId),
    folderId: 'folder-1',
    driveFileId: `drive-${mediaId}`,
    batchId: 'batch-1',
    filename: `${mediaId}.jpeg`,
    mimeType: 'image/jpeg',
    source: 'GMBOT',
    status: 'AVAILABLE',
    publicationId: objectId('6b20e8daeb03647ac25d64aa'),
    uploadedAt: new Date('2026-12-01T00:00:00.000Z'),
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    reservationToken: 'must-not-be-printed',
    ...overrides,
  };
}

function connection(overrides = {}) {
  return {
    _id: objectId(ids.replacementConnectionId),
    workspace: objectId(ids.workspaceId),
    user: objectId('6b08339b82323a1511891928'),
    credentials: { access: 'encrypted-access', refresh: 'encrypted-refresh', scopes: ['https://www.googleapis.com/auth/drive.file'] },
    ...overrides,
  };
}

function report(overrides = {}) {
  return {
    workspaceId: ids.workspaceId,
    mediaCount: 10,
    expectedCount: 10,
    stopped: false,
    results: mediaIds.map((mediaId, index) => ({ mediaId, result: index === 9 ? 'not_found' : 'accessible' })),
    ...overrides,
  };
}

function fakeDb(records, replacement = connection()) {
  const calls = [];
  const db = {
    calls,
    collection(name) {
      return {
        find: (filter, options) => {
          calls.push({ name, operation: 'find', filter, options });
          const rows = records.filter((record) => matches(record, filter));
          return { toArray: async () => rows };
        },
        findOne: async (filter, options) => {
          calls.push({ name, operation: 'findOne', filter, options });
          if (name === 'googleconnections') return matches(replacement, filter) ? replacement : null;
          return records.find((record) => matches(record, filter)) || null;
        },
        updateOne: async (filter, update, options) => {
          calls.push({ name, operation: 'updateOne', filter, update, options });
          const record = records.find((item) => matches(item, filter));
          if (!record) return { matchedCount: 0, modifiedCount: 0 };
          Object.assign(record, update.$set);
          return { matchedCount: 1, modifiedCount: 1 };
        },
      };
    },
  };
  return db;
}

function fakeClient() {
  return {
    startSession() {
      return {
        withTransaction: async (callback) => callback(),
        endSession: async () => {},
      };
    },
  };
}

test('plans exactly accessible records and excludes the not_found record', async () => {
  const records = mediaIds.map((mediaId) => mediaRecord(mediaId));
  const db = fakeDb(records);
  const plan = await planGoogleDriveMediaConnectionMigration({ db, verificationReport: report(), ...ids });

  assert.equal(plan.mode, 'dry-run');
  assert.deepEqual(plan.verification.accessibleMediaIds, mediaIds.slice(0, 9));
  assert.equal(plan.before.length, 9);
  assert.equal(plan.after.length, 9);
  assert.equal(plan.rollbackManifest.length, 9);
  assert.equal(plan.before.some((item) => item.mediaId === mediaIds[9]), false);
  assert.equal(plan.after.some((item) => item.mediaId === mediaIds[9]), false);
  assert.equal(plan.rollbackManifest.some((item) => item.mediaId === mediaIds[9]), false);
  assert.equal(plan.concurrency.updateManyUsed, false);
  assert.doesNotMatch(JSON.stringify(plan), /must-not-be-printed/);
  assert.equal(db.calls.some((call) => call.operation.includes('update')), false);
});

test('aborts when an accessible record belongs to another workspace', async () => {
  const records = mediaIds.map((mediaId) => mediaRecord(mediaId));
  records[0].workspace = objectId('6b08339d82323a1511891930');
  await assert.rejects(
    () => planGoogleDriveMediaConnectionMigration({ db: fakeDb(records), verificationReport: report(), ...ids }),
    (error) => error.code === 'media_wrong_workspace' && error.details.mediaId === mediaIds[0],
  );
});

test('aborts when a candidate was already migrated', async () => {
  const records = mediaIds.map((mediaId) => mediaRecord(mediaId));
  records[0].googleConnection = objectId(ids.replacementConnectionId);
  await assert.rejects(
    () => planGoogleDriveMediaConnectionMigration({ db: fakeDb(records), verificationReport: report(), ...ids }),
    (error) => error.code === 'media_already_migrated' && error.details.mediaId === mediaIds[0],
  );
});

test('aborts on an unexpected verification result count before database reads', async () => {
  const db = fakeDb(mediaIds.map((mediaId) => mediaRecord(mediaId)));
  const invalidReport = report({ results: mediaIds.slice(0, 8).map((mediaId) => ({ mediaId, result: 'accessible' })) });
  await assert.rejects(
    () => planGoogleDriveMediaConnectionMigration({ db, verificationReport: invalidReport, ...ids }),
    (error) => error.code === 'verification_count_mismatch' || error.code === 'verification_results_count_mismatch',
  );
  assert.equal(db.calls.length, 0);
});

test('aborts when the database old-reference count changes', async () => {
  const records = mediaIds.slice(0, 9).map((mediaId) => mediaRecord(mediaId));
  await assert.rejects(
    () => planGoogleDriveMediaConnectionMigration({ db: fakeDb(records), verificationReport: report(), ...ids }),
    (error) => error.code === 'media_strict_filter_mismatch' || error.code === 'unexpected_record_count',
  );
});

test('apply mode updates only the nine strict candidates and returns manifests', async () => {
  const records = mediaIds.map((mediaId) => mediaRecord(mediaId));
  const db = fakeDb(records);
  const result = await applyGoogleDriveMediaConnectionMigration({ db, client: fakeClient(), verificationReport: report(), ...ids });

  assert.equal(result.mode, 'applied');
  assert.equal(result.result.updatedCount, 9);
  assert.equal(result.before.length, 9);
  assert.equal(result.after.length, 9);
  assert.equal(result.rollbackManifest.length, 9);
  assert.equal(records.slice(0, 9).every((record) => record.googleConnection.toString() === ids.replacementConnectionId), true);
  assert.equal(records[9].googleConnection.toString(), ids.oldConnectionId);
  const updates = db.calls.filter((call) => call.operation === 'updateOne');
  assert.equal(updates.length, 9);
  assert.equal(updates.every((call) => Object.keys(call.filter).sort().join(',') === '_id,googleConnection,workspace'), true);
  assert.equal(updates.every((call) => call.update.$set.googleConnection.toString() === ids.replacementConnectionId), true);
});

test('apply mode aborts when an optimistic update does not match', async () => {
  const records = mediaIds.map((mediaId) => mediaRecord(mediaId));
  const db = fakeDb(records);
  const original = db.collection('googledrivemedias').updateOne;
  let updateCount = 0;
  db.collection = (name) => {
    const collection = name === 'googledrivemedias' ? {
      ...fakeDb(records).collection(name),
    } : fakeDb(records).collection(name);
    if (name === 'googledrivemedias') {
      collection.updateOne = async (...args) => {
        updateCount += 1;
        if (updateCount === 1) return { matchedCount: 0, modifiedCount: 0 };
        return original(...args);
      };
    }
    return collection;
  };
  await assert.rejects(
    () => applyGoogleDriveMediaConnectionMigration({ db, client: fakeClient(), verificationReport: report(), ...ids }),
    (error) => error.code === 'concurrent_modification',
  );
});

