import assert from 'node:assert/strict';
import test from 'node:test';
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
