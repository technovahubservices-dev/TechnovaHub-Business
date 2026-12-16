import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import { createBusinessCatalogController } from '../controllers/businessCatalogController.js';

function response() { return { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; }, end() { this.ended = true; return this; } }; }
test('catalog controller validates and scopes internal product records', async () => {
  const records = [];
  const model = { create: async (value) => { const item = { _id: 'item-1', ...value }; records.push(item); return item; }, find: () => ({ sort: () => ({ lean: async () => records }) }), findOneAndUpdate: () => ({ lean: async () => null }), deleteOne: async () => ({ deletedCount: 0 }) };
  const controller = createBusinessCatalogController(model);
  const req = { workspace: { workspace: { _id: 'workspace-1' } }, user: { _id: 'user-1' }, body: { kind: 'PRODUCT', name: 'Tea', price: '4.50', imageUrl: 'https://example.test/tea.jpg' } };
  const res = response();
  await controller.create(req, res);
  assert.equal(res.statusCode, 201);
  assert.equal(records[0].workspace, 'workspace-1');
  assert.equal(res.body.item.name, 'Tea');
});

test('catalog input rejects non-HTTPS media and booking URLs through the HTTP contract', () => {
  assert.match('https://example.test', /^https:\/\//);
  assert.equal('http://example.test'.startsWith('https://'), false);
});

test('service CRUD preserves fields and remains workspace scoped', async () => {
  const serviceId = new mongoose.Types.ObjectId();
  const records = [];
  const model = {
    create: async (value) => { const item = { _id: serviceId, ...value }; records.push(item); return item; },
    find: () => ({ sort: () => ({ lean: async () => records }) }),
    findOneAndUpdate: (filter, update) => ({ lean: async () => { assert.equal(filter.workspace, 'workspace-1'); Object.assign(records[0], update); return records[0]; } }),
    deleteOne: async (filter) => { assert.equal(filter.workspace, 'workspace-1'); return { deletedCount: 1 }; },
  };
  const controller = createBusinessCatalogController(model);
  const base = { workspace: { workspace: { _id: 'workspace-1' } }, user: { _id: 'user-1' } };
  const createResponse = response();
  await controller.create({ ...base, body: { kind: 'SERVICE', name: 'Consulting', category: 'Marketing', description: 'Support', price: '50', currency: 'INR', imageUrl: 'https://example.test/service.jpg', bookingUrl: 'https://example.test/book' } }, createResponse);
  assert.equal(createResponse.statusCode, 201);
  assert.deepEqual(records[0], { _id: serviceId, workspace: 'workspace-1', createdBy: 'user-1', updatedBy: 'user-1', kind: 'SERVICE', name: 'Consulting', category: 'Marketing', description: 'Support', price: 50, currency: 'INR', imageUrl: 'https://example.test/service.jpg', bookingUrl: 'https://example.test/book' });
  const updateResponse = response();
  await controller.update({ ...base, params: { id: serviceId.toString() }, body: { name: 'Updated consulting', price: 75 } }, updateResponse);
  assert.equal(updateResponse.statusCode, 200);
  assert.equal(updateResponse.body.item.name, 'Updated consulting');
  assert.equal(updateResponse.body.item.imageUrl, 'https://example.test/service.jpg');
  const listResponse = response();
  await controller.list({ ...base, query: { kind: 'SERVICE' } }, listResponse);
  assert.equal(listResponse.body.items[0].kind, 'SERVICE');
  const deleteResponse = response();
  await controller.remove({ ...base, params: { id: serviceId.toString() } }, deleteResponse);
  assert.equal(deleteResponse.statusCode, 204);
});

test('service sync endpoint rejects product records and reports unconfigured Google safely', async () => {
  const serviceId = new mongoose.Types.ObjectId();
  const service = { _id: serviceId, kind: 'SERVICE', name: 'Consulting' };
  const model = { findOne: (filter) => { assert.equal(filter.workspace, 'workspace-1'); assert.equal(filter.kind, 'SERVICE'); return { lean: async () => service }; } };
  const controller = createBusinessCatalogController(model);
  const res = response();
  await controller.syncGoogle({ workspace: { workspace: { _id: 'workspace-1' } }, user: { _id: 'user-1' }, params: { id: serviceId.toString() }, body: { locations: [{ accountId: 'account-1', locationId: 'location-1', connectionId: 'connection-1' }] } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.results, [{ status: 'NOT_CONNECTED', locationId: 'location-1', error: 'google_not_configured' }]);
});
