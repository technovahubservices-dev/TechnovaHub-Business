import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import test from 'node:test';
import GooglePostAutomationSettings from '../models/GooglePostAutomationSettings.js';
import { runWeeklyGooglePostGeneration } from '../services/googlePostGenerationScheduler.js';

const chain = (value) => ({ select: () => ({ lean: async () => value }), lean: async () => value });

function models({ settings, draft, media, onUpdate = () => {} }) {
  const operation = { _id: new mongoose.Types.ObjectId(), version: 1, status: 'SCHEDULED', toObject() { return this; } };
  const operations = {
    findOne: () => ({ lean: async () => null }),
    create: async (value) => Object.assign(operation, value),
    findOneAndUpdate: () => ({ lean: async () => ({ ...operation, status: 'QUEUED', queueJobId: 'google-job' }) }),
    updateOne: async (filter, update) => { onUpdate(filter, update); return { matchedCount: 1 }; },
  };
  return {
    settingsModel: { find: () => ({ sort: () => ({ limit: () => ({ lean: async () => [settings] }) }) }) },
    connectionModel: { findOne: () => chain({ _id: 'google-connection', user: 'owner-1' }) },
    linkModel: { findOne: () => chain({ _id: 'location-link' }) },
    operationModel: operations,
    draftModel: { find: () => ({ lean: async () => [] }), updateOne: async () => ({}) },
    mediaModel: { findOne: () => chain(media) },
    generationService: { weekly: async () => [draft] },
  };
}

test('automation settings keep Google enabled by default and Instagram disabled', () => {
  assert.equal(GooglePostAutomationSettings.schema.path('publishToGoogle').defaultValue, true);
  assert.equal(GooglePostAutomationSettings.schema.path('publishToInstagram').defaultValue, false);
});

test('weekly scheduling creates separate Google and Instagram operations from one approved JPEG asset', async () => {
  const draft = { _id: 'draft-1', mediaAsset: 'media-1', content: 'The approved caption', scheduledAt: new Date(Date.now() + 3_600_000), topicType: 'STANDARD' };
  const settings = { workspace: 'workspace-1', googleConnection: 'google-1', accountId: 'account-1', locationId: 'location-1', instagramConnection: 'instagram-1', publishToGoogle: true, publishToInstagram: true, postMode: 'AUTOMATIC', automaticPostsEnabled: true, consentStatus: 'GRANTED', consentVersion: 'v1', consentAcceptedAt: new Date(Date.now() - 1000), timezone: 'UTC' };
  const updates = [];
  const calls = [];
  const deps = models({ settings, draft, media: { _id: 'media-1', status: 'AVAILABLE', mimeType: 'image/jpeg' }, onUpdate: (_filter, update) => updates.push(update) });
  const mediaService = {
    reserve: async (input) => { calls.push(['reserve', input]); return { _id: 'media-1', status: 'RESERVED', publicationId: input.publicationId, reservationToken: 'reservation' }; },
    publishSource: (media) => `https://api.example.test/media/${media._id}`,
    release: async (input) => calls.push(['release', input]),
  };
  const crossPublisher = { prepare: async (input) => { calls.push(['instagram', input]); return { publication: { id: 'instagram-publication-1', status: 'SCHEDULED' } }; } };
  const result = await runWeeklyGooglePostGeneration({ ...deps, crossPublisher, mediaService, scheduleAction: async () => ({ queueJobId: 'google-job' }), redis: { set: async () => 'OK', eval: async () => 1 }, logger: { info: () => {}, warn: (...args) => console.log('DEBUG', ...args) } });
  assert.equal(result[0].scheduled, 1);
  assert.equal(calls[1][0], 'instagram');
  assert.equal(calls[1][1].caption, draft.content);
  assert.equal(calls[1][1].workspaceId, settings.workspace);
  assert.equal(updates.some((update) => update.$set?.instagramPublication === 'instagram-publication-1'), true);
});

test('Instagram preparation failure does not block Google scheduling and releases its reservation', async () => {
  const settings = { workspace: 'workspace-2', googleConnection: 'google-2', accountId: 'account-2', locationId: 'location-2', instagramConnection: 'instagram-2', publishToGoogle: true, publishToInstagram: true, postMode: 'AUTOMATIC', automaticPostsEnabled: true, consentStatus: 'GRANTED', consentVersion: 'v1', consentAcceptedAt: new Date(Date.now() - 1000), timezone: 'UTC' };
  const draft = { _id: 'draft-2', mediaAsset: 'media-2', content: 'Caption', scheduledAt: new Date(Date.now() + 3_600_000), topicType: 'STANDARD' };
  const calls = [];
  const deps = models({ settings, draft, media: { _id: 'media-2', status: 'AVAILABLE', mimeType: 'image/jpeg' } });
  const result = await runWeeklyGooglePostGeneration({
    ...deps,
    mediaService: {
      reserve: async (input) => ({ _id: 'media-2', status: 'RESERVED', publicationId: input.publicationId, reservationToken: 'reservation' }),
      publishSource: () => 'https://api.example.test/media/media-2',
      release: async (input) => calls.push(input),
    },
    crossPublisher: { prepare: async () => { throw Object.assign(new Error('Instagram unavailable'), { code: 'instagram_connection_unavailable' }); } },
    scheduleAction: async () => ({ queueJobId: 'google-job' }),
    redis: { set: async () => 'OK', eval: async () => 1 },
    logger: { info: () => {}, warn: (...args) => console.log('DEBUG', ...args) },
  });
  assert.equal(result[0].scheduled, 1);
  assert.equal(result[0].status, 'COMPLETED');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].workspaceId, settings.workspace);
  assert.ok(calls[0].publicationId);
});

test('Instagram opt-out leaves the existing Google-only scheduling path unchanged', async () => {
  const settings = { workspace: 'workspace-3', googleConnection: 'google-3', accountId: 'account-3', locationId: 'location-3', publishToGoogle: true, publishToInstagram: false, postMode: 'AUTOMATIC', automaticPostsEnabled: true, consentStatus: 'GRANTED', consentVersion: 'v1', consentAcceptedAt: new Date(Date.now() - 1000), timezone: 'UTC' };
  const draft = { _id: 'draft-3', content: 'Google only', scheduledAt: new Date(Date.now() + 3_600_000), topicType: 'STANDARD' };
  const deps = models({ settings, draft, media: null });
  let prepared = 0;
  const result = await runWeeklyGooglePostGeneration({ ...deps, crossPublisher: { prepare: async () => { prepared += 1; } }, mediaService: { reserve: async () => null }, scheduleAction: async () => ({ queueJobId: 'google-job' }), redis: { set: async () => 'OK', eval: async () => 1 } });
  assert.equal(result[0].scheduled, 1);
  assert.equal(prepared, 0);
});
