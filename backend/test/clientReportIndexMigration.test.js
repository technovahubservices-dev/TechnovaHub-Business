import test from 'node:test';
import assert from 'node:assert/strict';
import { migrateClientReportIndexes, OLD_INDEX, NEW_INDEX } from '../scripts/migrateClientReportIndexes.js';

const record = (id, workspace, month, locationId) => ({ _id: id, workspace, month, ...(locationId === undefined ? {} : { locationId }) });
function collection(records, indexes = [{ name: OLD_INDEX, key: { workspace: 1, month: 1 }, unique: true }]) {
  const calls = [];
  return {
    calls,
    find: () => ({ toArray: async () => records }),
    indexes: async () => indexes,
    createIndex: async (...args) => { calls.push(['createIndex', ...args]); return NEW_INDEX; },
    dropIndex: async (name) => { calls.push(['dropIndex', name]); return name; },
  };
}

test('dry-run reports a single legacy report and does not change indexes', async () => {
  const db = collection([record('r1', 'w1', '2026-11')]);
  const result = await migrateClientReportIndexes({ collection: db, dryRun: true });
  assert.deepEqual(result.legacyRecords, ['r1']);
  assert.equal(result.conflicts.length, 0);
  assert.equal(result.action, 'would_create_new_index_then_drop_old');
  assert.deepEqual(db.calls, []);
});

test('confirmed migration allows multiple locations in one month and orders create before drop', async () => {
  const db = collection([record('r1', 'w1', '2026-11', '100'), record('r2', 'w1', '2026-11', '200')]);
  const result = await migrateClientReportIndexes({ collection: db, dryRun: false });
  assert.equal(result.blocked, false);
  assert.deepEqual(db.calls.map((call) => call[0]), ['createIndex', 'dropIndex']);
  assert.equal(db.calls[1][1], OLD_INDEX);
});

test('duplicate workspace/month/location records block migration without writes', async () => {
  const db = collection([record('r1', 'w1', '2026-11', '100'), record('r2', 'w1', '2026-11', '100')]);
  const result = await migrateClientReportIndexes({ collection: db, dryRun: false });
  assert.equal(result.blocked, true);
  assert.equal(result.reason, 'duplicate_workspace_month_location');
  assert.equal(db.calls.length, 0);
});

test('multiple legacy records for one workspace/month are treated as a conflict', async () => {
  const db = collection([record('r1', 'w1', '2026-11'), record('r2', 'w1', '2026-11')]);
  const result = await migrateClientReportIndexes({ collection: db, dryRun: false });
  assert.equal(result.blocked, true);
  assert.equal(result.conflicts[0].key, 'w1:2026-11:<legacy>');
  assert.equal(db.calls.length, 0);
});

test('repeated migration is idempotent when the new index already exists', async () => {
  const db = collection([record('r1', 'w1', '2026-11', '100')], [{ name: NEW_INDEX, key: { workspace: 1, month: 1, locationId: 1 }, unique: true }]);
  const result = await migrateClientReportIndexes({ collection: db, dryRun: false });
  assert.equal(result.action, 'migrated');
  assert.deepEqual(db.calls, []);
});

test('when both indexes exist, dry-run reports the old index as pending removal', async () => {
  const db = collection([record('r1', 'w1', '2026-11', '100')], [
    { name: OLD_INDEX, key: { workspace: 1, month: 1 }, unique: true },
    { name: NEW_INDEX, key: { workspace: 1, month: 1, locationId: 1 }, unique: true },
  ]);
  const result = await migrateClientReportIndexes({ collection: db, dryRun: true });
  assert.equal(result.action, 'would_drop_old_index');
  assert.equal(result.wouldDrop, OLD_INDEX);
  assert.deepEqual(result.indexes, { newPresent: true, oldPresent: true, oldIndexName: OLD_INDEX });
  assert.deepEqual(db.calls, []);
});

test('when both indexes exist, confirm drops only the old index', async () => {
  const db = collection([record('r1', 'w1', '2026-11', '100')], [
    { name: OLD_INDEX, key: { workspace: 1, month: 1 }, unique: true },
    { name: NEW_INDEX, key: { workspace: 1, month: 1, locationId: 1 }, unique: true },
  ]);
  const result = await migrateClientReportIndexes({ collection: db, dryRun: false });
  assert.equal(result.action, 'migrated');
  assert.deepEqual(db.calls, [['dropIndex', OLD_INDEX]]);
});

test('index creation failure is surfaced and old index is not dropped', async () => {
  const db = collection([record('r1', 'w1', '2026-11', '100')]);
  db.createIndex = async () => { throw new Error('duplicate key'); };
  await assert.rejects(() => migrateClientReportIndexes({ collection: db, dryRun: false }), /duplicate key/);
  assert.deepEqual(db.calls, []);
});
