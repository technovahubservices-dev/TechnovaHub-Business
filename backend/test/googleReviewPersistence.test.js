import assert from 'node:assert/strict';
import test from 'node:test';
import { upsertGoogleReview } from '../services/googleReviewPersistenceService.js';

const identity = { workspace: 'workspace-1', googleConnection: 'connection-1', accountId: 'account-1', locationId: 'location-1', reviewId: 'review-1' };
const values = { ...identity, reviewText: 'Good', rating: 5, updateTime: new Date('2026-12-12T00:00:00.000Z'), reply: null };

function fakeModel({ delay = 0, legacyConflict = false } = {}) {
  const rows = [];
  const filters = [];
  return {
    rows,
    filters,
    findOne(filter) {
      filters.push(filter);
      return { lean: async () => rows.find((row) => Object.entries(filter).every(([key, value]) => String(row[key]) === String(value))) ?? null };
    },
    async create(value) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      const sameIdentity = rows.some((row) => ['workspace', 'googleConnection', 'accountId', 'locationId', 'reviewId'].every((key) => String(row[key]) === String(value[key])));
      const legacyIdentity = rows.some((row) => ['workspace', 'accountId', 'locationId', 'reviewId'].every((key) => String(row[key]) === String(value[key])));
      if (sameIdentity || (legacyConflict && legacyIdentity)) throw Object.assign(new Error('duplicate key'), { code: 11000, keyPattern: sameIdentity ? { workspace: 1, googleConnection: 1, accountId: 1, locationId: 1, reviewId: 1 } : { workspace: 1, accountId: 1, locationId: 1, reviewId: 1 } });
      const row = { _id: `review-${rows.length + 1}`, ...value };
      rows.push(row);
      return row;
    },
    async updateOne({ _id }, update) {
      const row = rows.find((item) => String(item._id) === String(_id));
      if (row) Object.assign(row, update.$set ?? {});
      return { modifiedCount: row ? 1 : 0 };
    },
  };
}

test('concurrent review upserts recover a duplicate-key race and persist one record', async () => {
  const model = fakeModel({ delay: 5 });
  const [first, second] = await Promise.all([
    upsertGoogleReview({ model, values }),
    upsertGoogleReview({ model, values: { ...values } }),
  ]);
  assert.equal(model.rows.length, 1);
  assert.equal([first.created, second.created].filter(Boolean).length, 1);
  assert.equal([first.raced, second.raced].filter(Boolean).length, 1);
  assert.equal(model.rows[0].reviewId, values.reviewId);
});

test('an existing review is updated using the complete connection-scoped identity', async () => {
  const model = fakeModel();
  model.rows.push({ _id: 'existing', ...values, reviewText: 'Old text' });
  const result = await upsertGoogleReview({ model, values: { ...values, reviewText: 'New text' } });
  assert.equal(result.created, false);
  assert.equal(result.changed, true);
  assert.equal(model.rows[0].reviewText, 'New text');
  assert.deepEqual(model.filters[0], {
    workspace: values.workspace,
    googleConnection: values.googleConnection,
    accountId: values.accountId,
    locationId: values.locationId,
    reviewId: values.reviewId,
  });
});

test('a duplicate from a legacy index with no connection-scoped record is not swallowed', async () => {
  const model = fakeModel({ legacyConflict: true });
  model.rows.push({ _id: 'other-connection', ...values, googleConnection: 'connection-2' });
  await assert.rejects(
    () => upsertGoogleReview({ model, values }),
    (error) => error.code === 11000,
  );
  assert.equal(model.rows.length, 1);
});

test('a provider response without reviewReply preserves an existing confirmed reply', async () => {
  const model = fakeModel();
  model.rows.push({ _id: 'replied', ...values, reply: { comment: 'Already answered' } });
  const result = await upsertGoogleReview({ model, values: { ...values, reply: null } });
  assert.equal(result.changed, false);
  assert.deepEqual(model.rows[0].reply, { comment: 'Already answered' });
});

