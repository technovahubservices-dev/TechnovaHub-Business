import assert from 'node:assert/strict';
import test from 'node:test';
import ReviewProcessingClaim, { REVIEW_PROCESSING_CLAIM_IDENTITY_INDEX } from '../models/ReviewProcessingClaim.js';
import { migrateReviewProcessingClaimIndexes, OLD_INDEX, NEW_INDEX, OPERATION_KEY_INDEX } from '../scripts/migrateReviewProcessingClaimIndexes.js';

const baseIndexes = ({ old = true, replacement = false } = {}) => [
  { name: OPERATION_KEY_INDEX, key: { operationKey: 1 }, unique: true },
  ...(old ? [{ name: OLD_INDEX, key: { workspace: 1, accountId: 1, locationId: 1, reviewId: 1, operationVersion: 1 }, unique: true }] : []),
  ...(replacement ? [{ name: NEW_INDEX, key: { workspace: 1, googleConnection: 1, accountId: 1, locationId: 1, reviewId: 1, operationVersion: 1 }, unique: true }] : []),
];
const claim = (id, extra = {}) => ({ _id: id, workspace: 'w', googleConnection: 'c', accountId: 'a', locationId: 'l', reviewId: id, operationVersion: 'v1', ...extra });
function collection(records, indexes = baseIndexes()) {
  const calls = [];
  return {
    calls,
    find: () => ({ toArray: async () => records }),
    indexes: async () => indexes,
    createIndex: async (...args) => { calls.push(['createIndex', ...args]); return NEW_INDEX; },
    dropIndex: async (name) => { calls.push(['dropIndex', name]); return name; },
  };
}

test('schema declares the connection-scoped unique identity and keeps operationKey unique', () => {
  const indexes = ReviewProcessingClaim.schema.indexes();
  assert.ok(indexes.some(([key, options]) => key.googleConnection === 1 && key.workspace === 1 && key.operationVersion === 1 && options.unique && options.name === REVIEW_PROCESSING_CLAIM_IDENTITY_INDEX));
  assert.ok(indexes.some(([key, options]) => key.operationKey === 1 && options.unique));
  assert.equal(ReviewProcessingClaim.schema.path('googleConnection').options.required, undefined);
  assert.equal(ReviewProcessingClaim.schema.options.autoIndex, false);
});

test('legacy claims without googleConnection are preserved and reported in dry-run', async () => {
  const db = collection([claim('legacy', { googleConnection: undefined })]);
  const result = await migrateReviewProcessingClaimIndexes({ collection: db, dryRun: true });
  assert.deepEqual(result.legacyRecords, ['legacy']);
  assert.equal(result.action, 'would_create_new_index_then_drop_old');
  assert.deepEqual(db.calls, []);
});

test('duplicate identities block migration without changing indexes', async () => {
  const db = collection([claim('one', { reviewId: 'same-review' }), claim('two', { reviewId: 'same-review' })]);
  const result = await migrateReviewProcessingClaimIndexes({ collection: db, dryRun: false });
  assert.equal(result.blocked, true);
  assert.equal(result.reason, 'duplicate_workspace_connection_account_location_review_operation');
  assert.equal(result.conflicts.length, 1);
  assert.deepEqual(db.calls, []);
});

test('confirmed migration creates replacement before dropping only the old index', async () => {
  const db = collection([claim('one')]);
  const result = await migrateReviewProcessingClaimIndexes({ collection: db, dryRun: false });
  assert.equal(result.blocked, false);
  assert.deepEqual(db.calls.map((call) => call[0]), ['createIndex', 'dropIndex']);
  assert.deepEqual(db.calls[0][1], { workspace: 1, googleConnection: 1, accountId: 1, locationId: 1, reviewId: 1, operationVersion: 1 });
  assert.deepEqual(db.calls[0][2], { unique: true, name: NEW_INDEX });
  assert.equal(db.calls[1][1], OLD_INDEX);
});

test('existing replacement index is idempotent and preserves operationKey', async () => {
  const db = collection([claim('one')], baseIndexes({ old: false, replacement: true }));
  const result = await migrateReviewProcessingClaimIndexes({ collection: db, dryRun: false });
  assert.equal(result.action, 'already_migrated');
  assert.deepEqual(db.calls, []);
});

test('unexpected or non-unique target indexes block migration', async () => {
  const db = collection([claim('one')], [
    { name: OPERATION_KEY_INDEX, key: { operationKey: 1 }, unique: true },
    { name: NEW_INDEX, key: { workspace: 1, googleConnection: 1, accountId: 1, locationId: 1, reviewId: 1, operationVersion: 1 }, unique: false },
  ]);
  const result = await migrateReviewProcessingClaimIndexes({ collection: db, dryRun: true });
  assert.equal(result.blocked, true);
  assert.equal(result.reason, 'unexpected_target_index_definition');
  assert.deepEqual(db.calls, []);
});

test('replacement creation failure prevents legacy index removal', async () => {
  const db = collection([claim('one')]);
  db.createIndex = async (...args) => { db.calls.push(['createIndex', ...args]); throw new Error('index creation failed'); };
  await assert.rejects(() => migrateReviewProcessingClaimIndexes({ collection: db, dryRun: false }), /index creation failed/);
  assert.deepEqual(db.calls.map((call) => call[0]), ['createIndex']);
});
