import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import { createGoogleDriveMediaController, mediaErrorResponse } from '../controllers/googleDriveMediaController.js';
import { createGoogleDriveMediaService } from '../services/googleDriveMediaService.js';
import { requireAuth } from '../middleware/authMiddleware.js';

const mediaId = () => new mongoose.Types.ObjectId().toString();

function response() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; },
    set() { return this; },
  };
}

function reviewRequest(role = 'business_owner', body = {}) {
  return {
    params: { id: mediaId() },
    body,
    tenant: { role, businessId: 'workspace-1' },
    user: { _id: 'user-1' },
  };
}

test('authorized approval returns AVAILABLE media and records an audit event', async () => {
  const audits = [];
  const updated = { _id: mediaId(), filename: 'promo.png', status: 'AVAILABLE' };
  const service = { approve: async (input) => { assert.equal(input.workspaceId, 'workspace-1'); assert.equal(input.userId, 'user-1'); return updated; } };
  const controller = createGoogleDriveMediaController({ mediaService: service, auditRecorder: (event) => { audits.push(event); return Promise.resolve(); } });
  const req = reviewRequest(); req.params.id = String(updated._id);
  const res = response();
  await controller.approve(req, res);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.media.status, 'AVAILABLE');
  assert.equal(audits[0].action, 'google_drive_media.approved');
  assert.equal(audits[0].workspace, 'workspace-1');
  assert.equal(audits[0].resourceId, String(updated._id));
});

test('authorized rejection returns REJECTED media with the optional reason', async () => {
  let received;
  const updated = { _id: mediaId(), filename: 'promo.png', status: 'REJECTED', rejectionReason: 'Needs revision' };
  const controller = createGoogleDriveMediaController({
    mediaService: { reject: async (input) => { received = input; return updated; } },
    auditRecorder: () => Promise.resolve(),
  });
  const req = reviewRequest('administrator', { reason: 'Needs revision' }); req.params.id = String(updated._id);
  const res = response();
  await controller.reject(req, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.media.status, 'REJECTED');
  assert.equal(received.reason, 'Needs revision');
});

test('workspace library listing does not require a Google location scope', async () => {
  let received;
  const controller = createGoogleDriveMediaController({ mediaService: { list: async (scope) => { received = scope; return { media: [], counts: { total: 0 } }; } } });
  const res = response();
  await controller.library({ tenant: { businessId: 'workspace-1' } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(received, { workspaceId: 'workspace-1' });
});

test('non-review workspace roles cannot approve or reject media', async () => {
  let calls = 0;
  const controller = createGoogleDriveMediaController({ mediaService: { approve: async () => { calls += 1; }, reject: async () => { calls += 1; } } });
  for (const action of ['approve', 'reject']) {
    const res = response();
    await controller[action](reviewRequest('manager'), res);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'admin_required');
  }
  assert.equal(calls, 0);
});

test('invalid media IDs are rejected before a review transition is attempted', async () => {
  let calls = 0;
  const controller = createGoogleDriveMediaController({ mediaService: { approve: async () => { calls += 1; } } });
  const req = reviewRequest(); req.params.id = 'not-a-mongo-id';
  const res = response();
  await controller.approve(req, res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'invalid_media_id');
  assert.equal(calls, 0);
});

test('already approved and already rejected media return a conflict without reopening the lifecycle', async () => {
  const conflict = { status: 409, code: 'media_review_conflict', message: 'Only pending review media can be reviewed.' };
  const controller = createGoogleDriveMediaController({ mediaService: { approve: async () => { throw conflict; }, reject: async () => { throw conflict; } } });
  for (const action of ['approve', 'reject']) {
    const res = response();
    await controller[action](reviewRequest(), res);
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'media_review_conflict');
  }
});

test('the atomic pending-only transition rejects already approved and already rejected rows', async () => {
  const mediaModel = { findOneAndUpdate: () => ({ lean: async () => null }) };
  const service = createGoogleDriveMediaService({ connectionService: { withAccessToken: async () => ({}) }, mediaModel });
  await assert.rejects(() => service.approve({ workspaceId: 'workspace-1', mediaId: mediaId(), userId: 'user-1' }), { code: 'media_review_conflict', status: 409 });
  await assert.rejects(() => service.reject({ workspaceId: 'workspace-1', mediaId: mediaId(), userId: 'user-1' }), { code: 'media_review_conflict', status: 409 });
});

test('cross-workspace approval and rejection attempts cannot match another workspace', async () => {
  const rows = [
    { _id: 'media-a', workspace: 'workspace-a', status: 'PENDING_REVIEW' },
    { _id: 'media-b', workspace: 'workspace-b', status: 'PENDING_REVIEW' },
  ];
  const mediaModel = {
    findOneAndUpdate: (filter, update) => {
      const row = rows.find((item) => item._id === filter._id && item.workspace === filter.workspace && item.status === filter.status);
      if (row) Object.assign(row, update.$set);
      return { lean: async () => row ?? null };
    },
  };
  const service = createGoogleDriveMediaService({ connectionService: { withAccessToken: async () => ({}) }, mediaModel });
  await assert.rejects(() => service.approve({ workspaceId: 'workspace-b', mediaId: 'media-a', userId: 'owner-b' }), { code: 'media_review_conflict' });
  await assert.rejects(() => service.reject({ workspaceId: 'workspace-a', mediaId: 'media-b', userId: 'owner-a' }), { code: 'media_review_conflict' });
  assert.deepEqual(rows.map(({ _id, status }) => ({ _id, status })), [
    { _id: 'media-a', status: 'PENDING_REVIEW' },
    { _id: 'media-b', status: 'PENDING_REVIEW' },
  ]);
});

test('approval and rejection queries include the workspace boundary and only PENDING_REVIEW', async () => {
  const filters = [];
  const mediaModel = {
    findOneAndUpdate: (filter) => { filters.push(filter); return { lean: async () => null }; },
  };
  const service = createGoogleDriveMediaService({ connectionService: { withAccessToken: async () => ({}) }, mediaModel });
  await assert.rejects(() => service.approve({ workspaceId: 'workspace-a', mediaId: 'media-a', userId: 'owner-a' }), { code: 'media_review_conflict' });
  await assert.rejects(() => service.reject({ workspaceId: 'workspace-b', mediaId: 'media-b', userId: 'owner-b' }), { code: 'media_review_conflict' });
  assert.deepEqual(filters.map(({ workspace, _id, status }) => ({ workspace, _id, status })), [
    { workspace: 'workspace-a', _id: 'media-a', status: 'PENDING_REVIEW' },
    { workspace: 'workspace-b', _id: 'media-b', status: 'PENDING_REVIEW' },
  ]);
});

test('pending and rejected media cannot be reserved, while AVAILABLE media can', async () => {
  const filters = [];
  const mediaModel = {
    findOneAndUpdate: (filter) => {
      filters.push(filter);
      return { lean: async () => filters.length === 1 ? null : { _id: 'available-1', status: 'RESERVED' } };
    },
  };
  const service = createGoogleDriveMediaService({ connectionService: { withAccessToken: async () => ({}) }, mediaModel });
  const reserved = await service.reserve({ workspaceId: 'workspace-1', publicationId: 'post-1' });
  assert.equal(reserved.status, 'RESERVED');
  assert.equal(filters[1].status, 'AVAILABLE');
  assert.notEqual(filters[1].status, 'PENDING_REVIEW');
  assert.notEqual(filters[1].status, 'REJECTED');
});

test('approval does not call Drive or enqueue a publication', async () => {
  let providerCalls = 0;
  const mediaModel = { findOneAndUpdate: () => ({ lean: async () => ({ _id: mediaId(), status: 'AVAILABLE' }) }) };
  const service = createGoogleDriveMediaService({ connectionService: { withAccessToken: async () => { providerCalls += 1; return {}; } }, mediaModel });
  const result = await service.approve({ workspaceId: 'workspace-1', mediaId: mediaId(), userId: 'user-1' });
  assert.equal(result.status, 'AVAILABLE');
  assert.equal(providerCalls, 0);
});

test('missing authentication is rejected by the existing auth middleware', async () => {
  const res = response();
  await requireAuth({ secret: 'test-secret' })({ get: () => undefined }, res, () => assert.fail('unauthenticated request reached the controller'));
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.error, 'Authentication required.');
});

test('preview requests pass the authenticated user and workspace boundary to the Drive service', async () => {
  let received;
  const controller = createGoogleDriveMediaController({ mediaService: { streamPreview: async (input) => { received = input; throw Object.assign(new Error('not found'), { code: 'media_not_found', status: 404 }); } } });
  const req = { params: { id: mediaId() }, query: { variant: 'thumbnail' }, tenant: { businessId: 'workspace-1' }, user: { _id: 'user-1' }, id: 'request-1' };
  const res = response();
  await controller.preview(req, res);
  assert.equal(res.statusCode, 404);
  assert.equal(res.body.code, 'media_not_found');
  assert.deepEqual(received, { workspaceId: 'workspace-1', mediaId: req.params.id, userId: 'user-1', variant: 'thumbnail', requestId: 'request-1' });
});

test('preview error mapping distinguishes missing media, missing connection and database unavailability', () => {
  assert.deepEqual(mediaErrorResponse(Object.assign(new Error('missing media'), { code: 'media_not_found', status: 404 })), { status: 404, code: 'media_not_found', error: 'missing media' });
  assert.deepEqual(mediaErrorResponse(Object.assign(new Error('missing connection'), { code: 'media_connection_unavailable', status: 404 })), { status: 404, code: 'media_connection_unavailable', error: 'missing connection' });
  assert.deepEqual(mediaErrorResponse(Object.assign(new Error('not connected'), { name: 'MongoNotConnectedError' })), { status: 503, code: 'database_unavailable', error: 'The database is temporarily unavailable. Please retry.' });
});
