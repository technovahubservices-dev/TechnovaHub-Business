import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import GooglePostAutomationSettings from '../models/GooglePostAutomationSettings.js';
import GooglePostPublicationOperation from '../models/GooglePostPublicationOperation.js';
import ContentDraft from '../models/ContentDraft.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import GoogleConnection from '../models/GoogleConnection.js';
import { createGooglePostAutomationController } from '../controllers/googlePostAutomationController.js';
import { resolveGooglePostScope } from '../services/googlePostScope.js';

const workspace = new mongoose.Types.ObjectId('507f1f77bcf86cd799439801');
const user = new mongoose.Types.ObjectId('507f1f77bcf86cd799439802');
const connection = new mongoose.Types.ObjectId('507f1f77bcf86cd799439803');
const req = (body = {}, query = {}, role = 'business_owner') => ({ user: { _id: user }, tenant: { businessId: workspace, role }, body, query });
const res = () => ({ statusCode: 200, value: null, status(n) { this.statusCode = n; return this; }, json(v) { this.value = v; return this; } });

test('Google Posts settings defaults are disabled and suggestions-only', async (t) => {
  t.mock.method(GooglePostAutomationSettings, 'findOne', () => ({ lean: async () => null }));
  t.mock.method(GooglePostAutomationSettings, 'findOneAndUpdate', () => ({ lean: async () => ({ workspace, automaticPostsEnabled: false, postMode: 'SUGGESTIONS_ONLY', consentStatus: 'NOT_GRANTED' }) }));
  const out = res(); await createGooglePostAutomationController().get(req(), out);
  assert.equal(out.value.settings.automaticPostsEnabled, false); assert.equal(out.value.settings.postMode, 'SUGGESTIONS_ONLY');
});

test('automatic mode requires consent and revocation disables it', async (t) => {
  t.mock.method(GoogleConnection, 'findOne', () => ({ select: () => ({ lean: async () => ({ _id: connection }) }) }));
  t.mock.method(GoogleLocationLink, 'findOne', () => ({ lean: async () => ({ _id: 'link' }) }));
  let consented = false;
  t.mock.method(GooglePostAutomationSettings, 'findOne', () => ({ lean: async () => consented ? ({ consentStatus: 'GRANTED', consentVersion: 'v1', consentAcceptedAt: new Date() }) : null }));
  const saved = []; t.mock.method(GooglePostAutomationSettings, 'findOneAndUpdate', (filter, update) => { saved.push({ filter, update }); return { lean: async () => ({ ...filter, ...update.$set, automaticPostsEnabled: update.$set.automaticPostsEnabled ?? false }) }; });
  const c = createGooglePostAutomationController(); c.update = c.update.bind(c);
  const denied = res(); await c.update(req({ automaticPostsEnabled: true, connectionId: connection, accountId: 'a', locationId: 'l' }), denied); assert.equal(denied.statusCode, 400); assert.equal(denied.value.code, 'consent_required');
  const forged = res(); await c.update(req({ automaticPostsEnabled: true, postMode: 'AUTOMATIC', consentStatus: 'GRANTED', consentVersion: 'v1', connectionId: connection, accountId: 'a', locationId: 'l' }), forged); assert.equal(forged.statusCode, 400); assert.equal(forged.value.code, 'consent_required');
  const accepted = res(); await c.consent(req({ consent: true, consentVersion: 'v1', connectionId: connection, accountId: 'a', locationId: 'l' }), accepted); consented = true;
  const enabled = res(); await c.update(req({ automaticPostsEnabled: true, connectionId: connection, accountId: 'a', locationId: 'l' }), enabled); assert.equal(enabled.value.settings.automaticPostsEnabled, true);
  const revoked = res(); await c.update(req({ automaticPostsEnabled: false, connectionId: connection, accountId: 'a', locationId: 'l' }), revoked); assert.equal(revoked.value.settings.automaticPostsEnabled, false); assert.equal(saved.at(-1).update.$set.consentStatus, 'REVOKED');
});

test('unlinked locations and non-owners are rejected', async (t) => {
  t.mock.method(GoogleConnection, 'findOne', () => ({ select: () => ({ lean: async () => ({ _id: connection }) }) }));
  t.mock.method(GoogleLocationLink, 'findOne', () => ({ lean: async () => null }));
  const c = createGooglePostAutomationController(); const unlinked = res(); await c.update(req({ automaticPostsEnabled: false, connectionId: connection, accountId: 'a', locationId: 'l' }), unlinked); assert.equal(unlinked.statusCode, 403);
  const member = res(); await c.update(req({ connectionId: connection, accountId: 'a', locationId: 'l' }, {}, 'team_member'), member); assert.equal(member.statusCode, 403);
});

test('Google post scope rejects mismatched connection, account and location links', async (t) => {
  t.mock.method(GoogleConnection, 'findOne', (filter) => ({ select: () => ({ lean: async () => String(filter._id) === String(connection) ? ({ _id: connection, workspace }) : null }) }));
  t.mock.method(GoogleLocationLink, 'findOne', (filter) => ({
    select: () => ({ lean: async () => filter.accountResource === 'accounts/a' && filter.locationResource === 'accounts/a/locations/l' ? ({ _id: 'link' }) : null }),
  }));
  const valid = await resolveGooglePostScope({ workspace, googleConnection: connection, accountId: 'a', locationId: 'l' });
  assert.ok(valid);
  assert.equal(await resolveGooglePostScope({ workspace, googleConnection: connection, accountId: 'other', locationId: 'l' }), null);
  assert.equal(await resolveGooglePostScope({ workspace, googleConnection: new mongoose.Types.ObjectId(), accountId: 'a', locationId: 'l' }), null);
  assert.equal(await resolveGooglePostScope({ workspace, googleConnection: connection, accountId: 'a', locationId: 'other' }), null);
});

test('publication operation schema enforces required scope and unique idempotency metadata', async () => {
  const valid = new GooglePostPublicationOperation({ workspace, googleConnection: connection, accountId: 'a', locationId: 'l', draft: new mongoose.Types.ObjectId(), idempotencyKey: 'workspace:a:l:draft', attemptCount: 1, status: 'QUEUED' });
  await assert.doesNotReject(valid.validate());
  const missing = new GooglePostPublicationOperation({ workspace, idempotencyKey: 'x' });
  await assert.rejects(missing.validate(), /required/);
  assert.equal(GooglePostPublicationOperation.schema.indexes().some(([fields, opts]) => fields.idempotencyKey === 1 && opts.unique), true);
});

test('ContentDraft retains generic fields while accepting Google Post metadata', async () => {
  const draft = new ContentDraft({ workspace, title: 'Post', content: 'Body', topicType: 'EVENT', googleConnection: connection, accountId: 'a', locationId: 'l', scheduledTimezone: 'Asia/Calcutta', approvalStatus: 'PENDING', aiGenerated: true, createdBy: user, updatedBy: user });
  await assert.doesNotReject(draft.validate()); assert.equal(draft.content, 'Body'); assert.equal(draft.topicType, 'EVENT'); assert.equal(draft.locationId, 'l');
});
