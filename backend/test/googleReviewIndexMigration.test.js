import test from 'node:test';
import assert from 'node:assert/strict';
import { migrateGoogleReviewIndexes, OLD_INDEX, NEW_INDEX } from '../scripts/migrateGoogleReviewIndexes.js';

const row = (id, connection = 'c1') => ({ _id: id, workspace: 'w1', googleConnection: connection, accountId: 'a1', locationId: 'l1', reviewId: 'r1' });
const collection = (records, indexes = [{ name: OLD_INDEX, key: { workspace: 1, accountId: 1, locationId: 1, reviewId: 1 }, unique: true }]) => {
  const calls = [];
  return { calls, find: () => ({ toArray: async () => records }), indexes: async () => indexes, createIndex: async (...args) => { calls.push(['createIndex', ...args]); return NEW_INDEX; }, dropIndex: async (name) => { calls.push(['dropIndex', name]); return name; } };
};

test('review index migration creates the connection-scoped unique index before dropping legacy index', async () => {
  const db = collection([row('r1')]);
  const result = await migrateGoogleReviewIndexes({ collection: db, dryRun: false });
  assert.equal(result.action, 'migrated');
  assert.deepEqual(db.calls.map((call) => call[0]), ['createIndex', 'dropIndex']);
  assert.equal(db.calls[1][1], OLD_INDEX);
});

test('review index migration blocks legacy records without a connection', async () => {
  const db = collection([{ ...row('r1'), googleConnection: null }]);
  const result = await migrateGoogleReviewIndexes({ collection: db, dryRun: false });
  assert.equal(result.blocked, true);
  assert.equal(result.reason, 'review_records_missing_required_fields');
  assert.deepEqual(result.invalidRecords, [{ recordId: 'r1', missing: ['googleConnection'] }]);
  assert.deepEqual(db.calls, []);
});

test('empty collections still allow index migration and dry-run performs no writes', async () => {
  const db = collection([], []);
  const result = await migrateGoogleReviewIndexes({ collection: db, dryRun: true });
  assert.equal(result.action, 'would_create_new_index');
  assert.deepEqual(db.calls, []);
});

test('unexpected index key order is not treated as the legacy or replacement index', async () => {
  const db = collection([row('r1')], [
    { name: 'wrong-order', key: { accountId: 1, workspace: 1, locationId: 1, reviewId: 1 }, unique: true },
    { name: 'wrong-new-order', key: { googleConnection: 1, workspace: 1, accountId: 1, locationId: 1, reviewId: 1 }, unique: true },
  ]);
  const result = await migrateGoogleReviewIndexes({ collection: db, dryRun: true });
  assert.equal(result.action, 'would_create_new_index');
  assert.equal(result.indexes.oldPresent, false);
  assert.equal(result.indexes.newPresent, false);
  assert.deepEqual(db.calls, []);
});

test('non-unique replacement index blocks migration', async () => {
  const db = collection([row('r1')], [{ name: 'non-unique', key: { workspace: 1, googleConnection: 1, accountId: 1, locationId: 1, reviewId: 1 }, unique: false }]);
  const result = await migrateGoogleReviewIndexes({ collection: db, dryRun: false });
  assert.equal(result.blocked, true);
  assert.equal(result.reason, 'replacement_index_not_unique');
  assert.deepEqual(db.calls, []);
});

test('review index migration blocks duplicate connection-scoped reviews', async () => {
  const db = collection([row('r1'), row('r2')]);
  const result = await migrateGoogleReviewIndexes({ collection: db, dryRun: false });
  assert.equal(result.blocked, true);
  assert.equal(result.reason, 'duplicate_workspace_connection_location_review');
  assert.deepEqual(db.calls, []);
});

test('review index migration reports every missing indexed field before inspecting indexes', async () => {
  const db = collection([{ _id: 'r-missing', workspace: 'w1', googleConnection: 'c1', accountId: null, locationId: '', reviewId: undefined }]);
  const result = await migrateGoogleReviewIndexes({ collection: db, dryRun: true });
  assert.equal(result.blocked, true);
  assert.deepEqual(result.invalidRecords, [{ recordId: 'r-missing', missing: ['accountId', 'locationId', 'reviewId'] }]);
  assert.equal(result.indexes, undefined);
  assert.deepEqual(db.calls, []);
});

test('review index migration dry-run identifies the exact old index', async () => {
  const db = collection([row('r1')], [{ name: OLD_INDEX, key: { workspace: 1, accountId: 1, locationId: 1, reviewId: 1 }, unique: true }, { name: NEW_INDEX, key: { workspace: 1, googleConnection: 1, accountId: 1, locationId: 1, reviewId: 1 }, unique: true }]);
  const result = await migrateGoogleReviewIndexes({ collection: db, dryRun: true });
  assert.equal(result.action, 'would_drop_old_index');
  assert.equal(result.wouldDrop, OLD_INDEX);
  assert.deepEqual(db.calls, []);
});

test('failed legacy-index drop is reported after successful replacement creation', async () => {
  const db = collection([row('r1')]);
  db.dropIndex = async () => { throw new Error('drop failed'); };
  await assert.rejects(
    () => migrateGoogleReviewIndexes({ collection: db, dryRun: false }),
    (error) => error.message === 'drop failed' && error.migrationStage === 'drop_legacy_index',
  );
  assert.deepEqual(db.calls.map((call) => call[0]), ['createIndex']);
});

test('replacement creation failure is reported and legacy index is preserved', async () => {
  const db = collection([row('r1')]);
  db.createIndex = async () => { throw new Error('create failed'); };
  await assert.rejects(
    () => migrateGoogleReviewIndexes({ collection: db, dryRun: false }),
    (error) => error.message === 'create failed' && error.migrationStage === 'create_replacement_index',
  );
  assert.deepEqual(db.calls, []);
});
