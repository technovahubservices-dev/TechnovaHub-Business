import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import Business from '../models/Business.js';
import { createGooglePhotosController } from '../controllers/googlePhotosController.js';

const parent = 'accounts/123/locations/456';
const missing = () => Object.assign(new Error('missing'), { response: { status: 404 } });
function response() { return { statusCode: 200, status(n) { this.statusCode = n; return this; }, json(data) { this.data = data; return this; }, end() { return this; } }; }
test('photos validate scope, uploads, metadata and customer deletion', async (t) => {
  let linked = true;
  t.mock.method(Business, 'exists', async () => linked);
  const calls = [];
  const client = {
    list: async (_t, _p, page, customer) => { calls.push(['list', page, customer]); return { mediaItems: [{ name: `${parent}/media/item`, mediaFormat: 'PHOTO' }], nextPageToken: 'next', totalMediaItemCount: 1 }; },
    start: async () => { calls.push('start'); return { resourceName: 'upload/ref' }; },
    upload: async () => { calls.push('upload'); },
    create: async () => { calls.push('create'); return { name: `${parent}/media/item` }; },
    getCustomer: async () => { throw missing(); },
    get: async () => ({ name: `${parent}/media/item` }),
    remove: async () => { calls.push('delete'); },
    update: async () => ({ name: `${parent}/media/item` }),
  };
  const connection = { withAccessToken: async (_u, fn) => { try { return { data: await fn('mock') }; } catch (error) { return { providerError: error }; } } };
  const controller = createGooglePhotosController(connection, client);
  const req = { query: { accountId: '123', locationId: '456', pageSize: '20', pageToken: 'token' }, params: {}, body: {}, user: { _id: 'user' }, tenant: { businessId: 'business' } };
  let res = response(); await controller.list(req, res); assert.equal(res.data.nextPageToken, 'next'); assert.equal(calls[0][1].pageToken, 'token');
  res = response(); await controller.customers(req, res); assert.equal(calls[1][2], true);
  linked = false; res = response(); await controller.list(req, res); assert.equal(res.statusCode, 409); linked = true;
  req.params.mediaId = '../bad'; res = response(); await controller.remove(req, res); assert.equal(res.statusCode, 400);
  req.params.mediaId = 'item'; req.body = { category: 'COVER' }; res = response(); await controller.update(req, res); assert.equal(res.statusCode, 400);
  res = response(); await controller.remove(req, res); assert.equal(res.statusCode, 204);
  client.getCustomer = async () => ({ name: `${parent}/media/customers/item` }); res = response(); await controller.remove(req, res); assert.equal(res.statusCode, 404); assert.equal(calls.filter((c) => c === 'delete').length, 1);
  req.params = {}; req.file = { mimetype: 'image/png', buffer: Buffer.from('invalid'), size: 20 }; res = response(); await controller.upload(req, res); assert.equal(res.statusCode, 400);
  const buffer = await sharp({ create: { width: 300, height: 300, channels: 3, background: 'red' } }).png().toBuffer();
  req.file = { mimetype: 'image/png', buffer, size: buffer.length }; req.body = { category: 'PROFILE' }; res = response(); await controller.upload(req, res); assert.equal(res.statusCode, 201); assert.deepEqual(calls.slice(-3), ['start', 'upload', 'create']);
  req.body.category = 'EXTERIOR'; res = response(); await controller.upload(req, res); assert.equal(res.statusCode, 400);
});

test('videos validate metadata and use Google VIDEO media format', async (t) => {
  t.mock.method(Business, 'exists', async () => true);
  let payload; let inspected = false;
  const client = { start: async () => ({ resourceName: 'upload/video' }), upload: async () => {}, create: async (_token, _parent, data) => { payload = data; return { name: `${parent}/media/video` }; } };
  const connection = { withAccessToken: async (_u, fn) => ({ data: await fn('mock') }) };
  const controller = createGooglePhotosController(connection, client, async () => { inspected = true; return { duration: 12, width: 1280, height: 720 }; });
  const req = { query: { accountId: '123', locationId: '456' }, params: {}, body: { mediaFormat: 'VIDEO' }, file: { mimetype: 'video/mp4', size: 2 * 1024 * 1024, buffer: Buffer.from('video') }, user: { _id: 'user' }, tenant: { businessId: 'business' } };
  const res = response(); await controller.upload(req, res);
  assert.equal(res.statusCode, 201); assert.equal(inspected, true); assert.equal(payload.mediaFormat, 'VIDEO'); assert.equal(payload.locationAssociation.category, 'ADDITIONAL');
});

test('videos that fail duration or resolution validation are rejected before Google calls', async (t) => {
  t.mock.method(Business, 'exists', async () => true); let called = false;
  const controller = createGooglePhotosController({ withAccessToken: async () => { called = true; } }, {}, async () => { throw new Error('Video must be 30 seconds or shorter and at least 720p.'); });
  const req = { query: { accountId: '123', locationId: '456' }, params: {}, body: { mediaFormat: 'VIDEO' }, file: { mimetype: 'video/mp4', size: 1000, buffer: Buffer.from('video') }, user: { _id: 'user' }, tenant: { businessId: 'business' } };
  const res = response(); await controller.upload(req, res); assert.equal(res.statusCode, 400); assert.equal(called, false);
});

test('video media listing preserves thumbnail and preview URLs plus metadata', async (t) => {
  t.mock.method(Business, 'exists', async () => true);
  const connection = { withAccessToken: async (_u, fn) => ({ data: await fn('mock') }) };
  const item = { name: `${parent}/media/video`, mediaFormat: 'VIDEO', googleUrl: 'https://example.test/preview.jpg', thumbnailUrl: 'https://example.test/thumb.jpg', dimensions: { width: 1280, height: 720 }, description: 'Video preview' };
  const controller = createGooglePhotosController(connection, { list: async () => ({ mediaItems: [item] }) });
  const req = { query: { accountId: '123', locationId: '456' }, params: {}, body: {}, user: { _id: 'user' }, tenant: { businessId: 'business' } };
  const res = response(); await controller.list(req, res);
  assert.deepEqual(res.data.mediaItems[0], { name: item.name, id: 'video', googleUrl: item.googleUrl, thumbnailUrl: item.thumbnailUrl, category: null, mediaFormat: 'VIDEO', dimensions: item.dimensions, createTime: null, attribution: null, description: item.description });
});
