import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import test from 'node:test';
import { createGoogleInstagramCrossPublishService } from '../services/googleInstagramCrossPublishService.js';

const workspace = new mongoose.Types.ObjectId();
const user = new mongoose.Types.ObjectId();
const instagramConnection = new mongoose.Types.ObjectId();
const googleConnection = new mongoose.Types.ObjectId();
const mediaAsset = new mongoose.Types.ObjectId();
const publicationId = new mongoose.Types.ObjectId();
const chain = (value) => ({ select: () => ({ lean: async () => value }) });
const leanChain = (value) => ({ lean: async () => value });

function setup(overrides = {}) {
  const created = [];
  const queued = [];
  const asset = { _id: mediaAsset, workspace, googleConnection, driveFileId: 'drive-file', mimeType: 'image/jpeg', size: 1000, status: 'ready' };
  const publicationModel = {
    findOne: () => leanChain(overrides.existing || created[0] || null),
    create: async (value) => { const row = { _id: publicationId, ...value }; created.push(row); return row; },
    findOneAndUpdate: (_filter, update) => leanChain(overrides.updated !== undefined ? overrides.updated : { ...(created[0] || {}), queueJobId: update.$set.queueJobId }),
    updateOne: async (_filter, update) => { if (created[0] && update.$set) Object.assign(created[0], update.$set); return { matchedCount: 1 }; },
  };
  const service = createGoogleInstagramCrossPublishService({
    instagramConnectionModel: { findOne: () => chain(overrides.instagram === undefined ? { _id: instagramConnection, workspace, status: 'CONNECTED' } : overrides.instagram) },
    googleConnectionModel: { findOne: () => chain(overrides.google === undefined ? { _id: googleConnection, workspace, user } : overrides.google) },
    assetModel: { findOne: () => chain(overrides.asset === undefined ? asset : overrides.asset) },
    publicationModel,
    driveMediaService: overrides.driveMediaService || { refreshForPublication: async (value) => ({ url: `https://api.example.test/media/${value.assetId}` }) },
    enqueue: async (job) => { queued.push(job); return { id: 'instagram-job' }; },
    now: () => new Date('2027-01-15T04:30:00.000Z'),
  });
  return { service, created, queued, publicationModel };
}

const input = (overrides = {}) => ({
  workspaceId: workspace,
  userId: user,
  instagramConnectionId: instagramConnection,
  googleConnectionId: googleConnection,
  mediaAssetId: mediaAsset,
  caption: 'Same post caption',
  ...overrides,
});

test('cross-publishing creates an independent Instagram publication for immediate Google posts', async () => {
  const { service, created, queued } = setup();
  const result = await service.prepare(input());
  assert.equal(result.publication.status, 'SCHEDULED');
  assert.equal(created[0].caption, 'Same post caption');
  assert.equal(created[0].mediaProvider, 'GOOGLE_DRIVE');
  assert.equal(String(created[0].instagramConnection), String(instagramConnection));
  assert.equal(String(created[0].googleConnection), String(googleConnection));
  assert.equal(queued.length, 1);
  assert.equal(String(queued[0].workspace), String(workspace));
});

test('cross-publishing preserves the exact scheduled timestamp and deduplicates retries', async () => {
  const scheduledAt = new Date('2027-02-01T04:30:00.000Z');
  const { service, created, queued } = setup();
  const first = await service.prepare(input({ draftId: new mongoose.Types.ObjectId(), scheduledAt }));
  const second = await service.prepare(input({ draftId: new mongoose.Types.ObjectId(), scheduledAt, idempotencyKey: created[0].idempotencyKey }));
  assert.equal(new Date(created[0].scheduledAt).toISOString(), scheduledAt.toISOString());
  assert.equal(first.deduplicated, false);
  assert.equal(second.deduplicated, true);
  assert.equal(queued.length, 1);
});

test('cross-publishing rejects a disconnected Instagram account before Google publication can start', async () => {
  const { service } = setup({ instagram: null });
  await assert.rejects(() => service.prepare(input()), (error) => error.code === 'instagram_connection_missing');
});

test('cross-publishing rejects unavailable Drive access and does not fall back to ephemeral storage', async () => {
  const { service } = setup({ driveMediaService: { refreshForPublication: async () => { throw Object.assign(new Error('Reconnect Google Drive.'), { code: 'drive_scope_required', status: 409 }); } } });
  await assert.rejects(() => service.prepare(input()), (error) => error.code === 'drive_scope_required');
});

test('cross-publishing rejects non-JPEG and oversized Drive assets before queueing', async () => {
  const { service: pngService } = setup({ asset: { _id: mediaAsset, workspace, googleConnection, driveFileId: 'drive-file', mimeType: 'image/png', size: 1000, status: 'ready' } });
  await assert.rejects(() => pngService.prepare(input()), (error) => error.code === 'image_format_invalid');
  const { service: largeService } = setup({ asset: { _id: mediaAsset, workspace, googleConnection, driveFileId: 'drive-file', mimeType: 'image/jpeg', size: 5 * 1024 * 1024 + 1, status: 'ready' } });
  await assert.rejects(() => largeService.prepare(input()), (error) => error.code === 'image_file_too_large');
  const { service: unknownSizeService } = setup({ asset: { _id: mediaAsset, workspace, googleConnection, driveFileId: 'drive-file', mimeType: 'image/jpeg', status: 'ready' } });
  await assert.rejects(() => unknownSizeService.prepare(input()), (error) => error.code === 'image_file_too_large');
});

test('a Google retry reuses the same Instagram publication instead of publishing it again', async () => {
  const first = setup();
  const value = input({ idempotencyKey: 'stable-cross-publish-key' });
  await first.service.prepare(value);
  const second = setup({ existing: first.created[0] });
  const result = await second.service.prepare(value);
  assert.equal(result.deduplicated, true);
  assert.equal(second.created.length, 0);
  assert.equal(second.queued.length, 0);
});

test('Instagram queue failure records a terminal Instagram failure without changing Google state', async () => {
  const updates = [];
  const { service, created } = setup({});
  const failing = createGoogleInstagramCrossPublishService({
    instagramConnectionModel: { findOne: () => chain({ _id: instagramConnection, workspace, status: 'CONNECTED' }) },
    googleConnectionModel: { findOne: () => chain({ _id: googleConnection, workspace, user }) },
    assetModel: { findOne: () => chain({ _id: mediaAsset, workspace, googleConnection, driveFileId: 'drive-file', mimeType: 'image/jpeg', size: 1000, status: 'ready' }) },
    publicationModel: { ...setup().publicationModel, updateOne: async (_filter, update) => updates.push(update) },
    driveMediaService: { refreshForPublication: async () => ({ url: 'https://api.example.test/media/asset' }) },
    enqueue: async () => null,
  });
  await assert.rejects(() => failing.prepare(input()), (error) => error.code === 'queue_unavailable');
  assert.equal(updates[0].$set.status, 'FAILED');
  assert.equal(created.length, 0);
});

test('an immediate worker claim cannot turn a queued publication response into a false persistence failure', async () => {
  const { service, created } = setup({ updated: null });
  const result = await service.prepare(input());
  assert.equal(result.publication.id, String(publicationId));
  assert.equal(created.length, 1);
});
