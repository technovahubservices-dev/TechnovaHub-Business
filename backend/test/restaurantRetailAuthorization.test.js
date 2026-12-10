import test from 'node:test';
import assert from 'node:assert/strict';
import { createRestaurantRetailController } from '../controllers/restaurantRetailController.js';

const reqBase = { workspace: { workspace: { _id: 'workspace-1' }, role: 'staff', locationIds: ['location-1'] }, user: { _id: 'user-1' } };
const response = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } });
const chain = (value) => ({ lean: async () => value });

test('restaurant and retail reads reject locations outside the member assignment', async () => {
  let queried = false;
  const menuModel = { find() { queried = true; return chain([]); } };
  const retailModel = { findOne() { queried = true; return chain(null); } };
  const controller = createRestaurantRetailController(menuModel, retailModel);
  const req = { ...reqBase, query: { locationId: 'location-2' } };
  const menusRes = response(); await controller.menus(req, menusRes);
  const retailRes = response(); await controller.getRetail(req, retailRes);
  assert.equal(menusRes.statusCode, 403); assert.equal(retailRes.statusCode, 403); assert.equal(queried, false);
});

test('restaurant create and retail update reject unauthorized location IDs', async () => {
  let created = false;
  const menuModel = { create: async () => { created = true; } };
  const retailModel = { findOneAndUpdate: () => { created = true; return chain(null); } };
  const controller = createRestaurantRetailController(menuModel, retailModel);
  const menuRes = response(); await controller.createMenu({ ...reqBase, body: { locationId: 'location-2', name: 'Menu' } }, menuRes);
  const retailRes = response(); await controller.updateRetail({ ...reqBase, body: { locationId: 'location-2', shoppingUrl: 'https://example.com' } }, retailRes);
  assert.equal(menuRes.statusCode, 403); assert.equal(retailRes.statusCode, 403); assert.equal(created, false);
});

test('business owner retains access to all locations', async () => {
  const menuModel = { find: () => chain([{ name: 'Menu' }]) };
  const controller = createRestaurantRetailController(menuModel, {});
  const res = response(); await controller.menus({ workspace: { ...reqBase.workspace, role: 'business_owner', locationIds: ['location-1'] }, query: { locationId: 'location-2' } }, res);
  assert.equal(res.statusCode, 200); assert.equal(res.body.menus.length, 1);
});

test('retail settings persist pickup/delivery, shopping URL and notes for an authorized location', async () => {
  let update;
  const retailModel = { findOneAndUpdate: (query, values, options) => { update = { query, values, options }; return chain({ locationId: 'location-1', pickup: true, delivery: false, shoppingUrl: 'https://shop.example', storeNotes: 'Pickup at front desk' }); } };
  const controller = createRestaurantRetailController({}, retailModel);
  const res = response();
  await controller.updateRetail({ ...reqBase, body: { locationId: 'location-1', pickup: true, delivery: false, shoppingUrl: 'https://shop.example', storeNotes: 'Pickup at front desk' } }, res);
  assert.equal(res.statusCode, 200); assert.equal(res.body.profile.pickup, true); assert.equal(update.query.workspace, 'workspace-1'); assert.equal(update.query.locationId, 'location-1'); assert.equal(update.options.upsert, true);
});

test('retail settings reject non-HTTPS shopping links without writing', async () => {
  let called = false;
  const controller = createRestaurantRetailController({}, { findOneAndUpdate: () => { called = true; return chain(null); } });
  const res = response();
  await controller.updateRetail({ ...reqBase, body: { locationId: 'location-1', shoppingUrl: 'http://shop.example' } }, res);
  assert.equal(res.statusCode, 400); assert.equal(called, false);
});

test('retail settings GET returns the authorized location profile', async () => {
  const controller = createRestaurantRetailController({}, { findOne: (query) => chain({ ...query, pickup: false, delivery: true }) });
  const res = response();
  await controller.getRetail({ ...reqBase, query: { locationId: 'location-1' } }, res);
  assert.equal(res.statusCode, 200); assert.equal(res.body.profile.delivery, true); assert.equal(res.body.profile.workspace, 'workspace-1');
});
