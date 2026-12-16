import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import { createGooglePostSchedulingController } from '../controllers/googlePostSchedulingController.js';
import ContentDraft from '../models/ContentDraft.js';
import GooglePostAutomationSettings from '../models/GooglePostAutomationSettings.js';
import GooglePostPublicationOperation from '../models/GooglePostPublicationOperation.js';
import GoogleConnection from '../models/GoogleConnection.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';

const workspace = new mongoose.Types.ObjectId();
const connection = new mongoose.Types.ObjectId();
const draftId = new mongoose.Types.ObjectId();
const req = (settings) => ({ params: { id: draftId }, body: { connectionId: connection, accountId: 'account-1', locationId: 'location-1', scheduledAt: new Date(Date.now() + 60_000).toISOString() }, query: {}, tenant: { businessId: workspace }, user: { _id: new mongoose.Types.ObjectId() }, _settings: settings });
const res = () => ({ statusCode: 200, value: null, status(code) { this.statusCode = code; return this; }, json(value) { this.value = value; return this; } });

for (const [name, settings] of [
  ['Auto OFF', { automaticPostsEnabled: false, postMode: 'SUGGESTIONS_ONLY' }],
  ['Suggestions Only', { automaticPostsEnabled: true, postMode: 'SUGGESTIONS_ONLY', consentStatus: 'NOT_GRANTED' }],
]) {
  test(`manual scheduling is persisted without an automatic job in ${name}`, async (t) => {
    t.mock.method(ContentDraft, 'findOne', () => ({ lean: async () => ({ _id: draftId, workspace, googleConnection: connection, accountId: 'account-1', locationId: 'location-1', approvalStatus: 'APPROVED' }) }));
    t.mock.method(GooglePostAutomationSettings, 'findOne', () => ({ lean: async () => settings }));
    t.mock.method(GoogleConnection, 'findOne', () => ({ select: () => ({ lean: async () => ({ _id: connection, workspace }) }) }));
    t.mock.method(GoogleLocationLink, 'findOne', () => ({ select: () => ({ lean: async () => ({ _id: 'link', googleConnection: connection }) }) }));
    t.mock.method(GooglePostPublicationOperation, 'findOne', () => ({ lean: async () => null }));
    t.mock.method(GooglePostPublicationOperation, 'create', async (value) => ({ ...value, _id: 'operation-1' }));
    const out = res();
    await createGooglePostSchedulingController().schedule(req(settings), out);
    assert.equal(out.statusCode, 201);
    assert.equal(out.value.operation.operationType, 'MANUAL_CREATE');
    assert.equal(out.value.manualAuthorizationRequired, true);
  });
}

test('approved one-time scheduling in Automatic mode preserves the consent-gated queued path', async (t) => {
  t.mock.method(ContentDraft, 'findOne', () => ({ lean: async () => ({ _id: draftId, workspace, googleConnection: connection, accountId: 'account-1', locationId: 'location-1', approvalStatus: 'APPROVED' }) }));
  t.mock.method(GooglePostAutomationSettings, 'findOne', () => ({ lean: async () => ({ automaticPostsEnabled: true, postMode: 'AUTOMATIC', consentStatus: 'GRANTED', consentVersion: 'v1', consentAcceptedAt: new Date(Date.now() - 1000), timezone: 'UTC' }) }));
  t.mock.method(GoogleConnection, 'findOne', () => ({ select: () => ({ lean: async () => ({ _id: connection, workspace }) }) }));
  t.mock.method(GoogleLocationLink, 'findOne', () => ({ select: () => ({ lean: async () => ({ _id: 'link', googleConnection: connection }) }) }));
  t.mock.method(GooglePostPublicationOperation, 'findOne', () => ({ lean: async () => null }));
  t.mock.method(GooglePostPublicationOperation, 'create', async (value) => ({ ...value, _id: 'operation-automatic' }));
  t.mock.method(GooglePostPublicationOperation, 'findOneAndUpdate', () => ({ lean: async () => ({ _id: 'operation-automatic', status: 'QUEUED' }) }));
  const out = res();
  await createGooglePostSchedulingController({ scheduleAction: async () => ({ queueJobId: 'job-1' }) }).schedule(req(), out);
  assert.equal(out.statusCode, 201);
  assert.equal(out.value.operation.status, 'QUEUED');
});

test('concurrent scheduling duplicate-key race returns the existing scoped operation without queueing again', async (t) => {
  const settings = { automaticPostsEnabled: true, postMode: 'AUTOMATIC', consentStatus: 'GRANTED', consentVersion: 'v1', consentAcceptedAt: new Date(Date.now() - 1000), timezone: 'UTC' };
  const existing = { _id: 'operation-existing', workspace, googleConnection: connection, accountId: 'account-1', locationId: 'location-1', status: 'QUEUED' };
  t.mock.method(ContentDraft, 'findOne', () => ({ lean: async () => ({ _id: draftId, workspace, googleConnection: connection, accountId: 'account-1', locationId: 'location-1', approvalStatus: 'APPROVED' }) }));
  t.mock.method(GooglePostAutomationSettings, 'findOne', () => ({ lean: async () => settings }));
  t.mock.method(GoogleConnection, 'findOne', () => ({ select: () => ({ lean: async () => ({ _id: connection, workspace }) }) }));
  t.mock.method(GoogleLocationLink, 'findOne', () => ({ select: () => ({ lean: async () => ({ _id: 'link', googleConnection: connection }) }) }));
  let lookupCount = 0;
  t.mock.method(GooglePostPublicationOperation, 'findOne', (filter) => ({ lean: async () => { lookupCount += 1; return lookupCount > 2 ? existing : null; } }));
  let creates = 0;
  t.mock.method(GooglePostPublicationOperation, 'create', async () => { creates += 1; if (creates === 1) return existing; throw Object.assign(new Error('duplicate'), { code: 11000 }); });
  t.mock.method(GooglePostPublicationOperation, 'findOneAndUpdate', () => ({ lean: async () => ({ ...existing, status: 'QUEUED' }) }));
  let queued = 0;
  const controller = createGooglePostSchedulingController({ scheduleAction: async () => { queued += 1; return { queueJobId: 'job-1' }; } });
  const outputs = await Promise.all([req(settings), req(settings)].map(async (input) => { const out = res(); await controller.schedule(input, out); return out; }));
  assert.equal(creates, 2);
  assert.equal(queued, 1);
  assert.ok(outputs.some((out) => out.value?.deduplicated === true));
});
