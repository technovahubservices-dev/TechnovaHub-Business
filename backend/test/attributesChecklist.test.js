import test from 'node:test';
import assert from 'node:assert/strict';
import { createBusinessAttributesController } from '../controllers/businessAttributesController.js';
import { createChecklistController } from '../controllers/checklistController.js';

const workspace = '507f1f77bcf86cd799439011';
const req = (body = {}, query = {}) => ({ body, query, user: { _id: '507f1f77bcf86cd799439012' }, workspace: { workspace: { _id: workspace } } });
const response = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.value = value; return this; } });

test('business attributes are validated and persisted as internal values', async () => {
  let saved;
  const model = { findOne: async () => null, findOneAndUpdate: (filter, update) => ({ lean: async () => { saved = { ...update, _id: 'attr-1' }; return saved; } }) };
  const res = response();
  await createBusinessAttributesController(model).update(req({ locationId: 'loc-1', values: { parking: true, wifi: false } }), res);
  assert.equal(res.statusCode, 200); assert.equal(res.value.attributes.source, 'INTERNAL'); assert.equal(saved.values.parking, true);
});

test('checklist updates remain workspace scoped', async () => {
  let filter;
  const model = { find: () => ({ sort: () => ({ lean: async () => [] }) }), findOneAndUpdate: (query) => ({ lean: async () => { filter = query; return { _id: 'item-1', status: 'COMPLETED' }; } }) };
  const res = response();
  await createChecklistController(model).update({ ...req({ status: 'COMPLETED' }), params: { id: '507f1f77bcf86cd799439013' } }, res);
  assert.equal(res.statusCode, 200); assert.equal(String(filter.workspace), workspace);
});

test('checklist list seeds only applicable items and calculates progress from the same workspace', async () => {
  const records = [];
  const model = {
    bulkWrite: async (operations) => {
      for (const { updateOne } of operations) {
        records.push({ ...updateOne.update.$setOnInsert, ...updateOne.update.$set, ...updateOne.filter, _id: `${updateOne.filter.workspace}:${updateOne.filter.key}` });
      }
    },
    find: (filter) => ({
      sort: () => ({ lean: async () => records.filter((item) => String(item.workspace) === String(filter.workspace)) }),
    }),
  };
  const dependencies = {
    linkModel: { find: () => ({ lean: async () => [] }) },
    connectionModel: { find: () => ({ lean: async () => [] }) },
  };
  const res = response();
  await createChecklistController(model, dependencies).list(req(), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.value.items.length, 3);
  assert.equal(res.value.summary.applicable, 3);
  assert.equal(res.value.summary.completed, 0);
  assert.ok(records.every((item) => String(item.workspace) === workspace));
});
