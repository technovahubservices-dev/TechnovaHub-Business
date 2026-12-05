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
