import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import ContentDraft from '../models/ContentDraft.js';
import { createGooglePostDraftController } from '../controllers/googlePostDraftController.js';

const workspace = new mongoose.Types.ObjectId();
const connection = new mongoose.Types.ObjectId();
const user = new mongoose.Types.ObjectId();
const request = (scheduledAt, overrides = {}) => ({
  body: { businessId: workspace, connectionId: connection, accountId: 'account-1', locationId: 'location-1', title: 'Scheduled post', content: 'Hello from the composer', topicType: 'STANDARD', media: ['https://cdn.example.test/image.jpg'], scheduledAt, scheduledTimezone: 'Asia/Kolkata', ...overrides },
  query: {}, tenant: { businessId: workspace }, user: { _id: user },
});

test('scheduled EVENT draft persists validated CTA and event fields', async () => {
  let created;
  const draftModel = { create: async (value) => { created = value; return { _id: 'draft-event', ...value }; } };
  const out = response();
  await createGooglePostDraftController(null, { resolveScope: async () => true, draftModel }).create(request('2027-01-15T13:00', {
    topicType: 'EVENT', media: [], event: { title: 'Open day', start: '2027-01-20T10:00', end: '2027-01-20T12:00' }, callToAction: { actionType: 'LEARN_MORE', url: 'https://example.test/details' },
  }), out);
  assert.equal(out.statusCode, 201);
  assert.deepEqual(created.event, { title: 'Open day', start: '2027-01-20T10:00', end: '2027-01-20T12:00' });
  assert.deepEqual(created.callToAction, { actionType: 'LEARN_MORE', url: 'https://example.test/details' });
});
const response = () => ({ statusCode: 200, value: null, status(code) { this.statusCode = code; return this; }, json(value) { this.value = value; return this; } });

test('composer draft creation persists a scoped future Asia/Kolkata schedule', async (t) => {
  let created;
  const draftModel = { create: async (value) => { created = value; return { _id: 'draft-1', ...value }; } };
  const out = response();
  await createGooglePostDraftController(null, { resolveScope: async () => true, draftModel }).create(request('2027-01-15T13:00'), out);
  assert.equal(out.statusCode, 201);
  assert.equal(created.googleConnection, connection);
  assert.equal(created.locationId, 'location-1');
  assert.deepEqual(created.media, ['https://cdn.example.test/image.jpg']);
  assert.equal(created.scheduledTimezone, 'Asia/Kolkata');
  assert.equal(created.scheduledAt.toISOString(), '2027-01-15T07:30:00.000Z');
});

test('composer draft creation rejects a past schedule before persistence', async (t) => {
  const draftModel = { create: async () => { throw new Error('must not persist'); } };
  const out = response();
  await createGooglePostDraftController(null, { resolveScope: async () => true, draftModel }).create(request('2020-01-15T13:00'), out);
  assert.equal(out.statusCode, 400);
  assert.equal(out.value.code, 'invalid_schedule');
});

test('draft approval preserves the selected media references', async (t) => {
  const media = ['https://cdn.example.test/image.jpg'];
  const draftId = new mongoose.Types.ObjectId();
  t.mock.method(ContentDraft, 'findOneAndUpdate', () => ({ lean: async () => ({ _id: draftId, media, approvalStatus: 'APPROVED' }) }));
  const out = response();
  const controller = createGooglePostDraftController(null, { resolveScope: async () => true });
  await controller.approve({
    params: { id: draftId.toString() },
    body: { connectionId: connection, accountId: 'account-1', locationId: 'location-1' },
    query: {},
    tenant: { businessId: workspace },
    user: { _id: user },
  }, out);
  assert.equal(out.statusCode, 200);
  assert.deepEqual(out.value.draft.media, media);
  assert.equal(out.value.draft.approvalStatus, 'APPROVED');
});
