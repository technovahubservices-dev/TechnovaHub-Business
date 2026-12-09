import test from 'node:test';
import assert from 'node:assert/strict';
import { createBusinessAttributesController } from '../controllers/businessAttributesController.js';

const reqBase = { workspace: { workspace: { _id: 'workspace-1' }, role: 'staff', locationIds: ['location-1'] }, user: { _id: 'user-1' } };
const response = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } });

test('business attributes reject cross-location reads and internal writes', async () => {
  let queried = false;
  const model = { findOne() { queried = true; return { lean: async () => null }; }, findOneAndUpdate: async () => { queried = true; } };
  const controller = createBusinessAttributesController(model);
  const getResponse = response();
  await controller.get({ ...reqBase, query: { locationId: 'location-2' } }, getResponse);
  const updateResponse = response();
  await controller.update({ ...reqBase, body: { locationId: 'location-2', values: { parking: true } } }, updateResponse);
  assert.equal(getResponse.statusCode, 403);
  assert.equal(updateResponse.statusCode, 403);
  assert.equal(queried, false);
});

test('business owners retain unrestricted attribute access', async () => {
  const model = { findOne: () => ({ lean: async () => ({ values: { parking: true } }) }) };
  const controller = createBusinessAttributesController(model);
  const res = response();
  await controller.get({ ...reqBase, workspace: { ...reqBase.workspace, role: 'business_owner' }, query: { locationId: 'location-2' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.attributes.values.parking, true);
});
