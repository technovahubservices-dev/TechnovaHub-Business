import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import GooglePostAutomationSettings from '../models/GooglePostAutomationSettings.js';
import GooglePostPublicationOperation from '../models/GooglePostPublicationOperation.js';
import ContentDraft from '../models/ContentDraft.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import GoogleConnection from '../models/GoogleConnection.js';
import InstagramConnection from '../models/InstagramConnection.js';
import { cancelFutureWeeklyPublicationOperations, createGooglePostAutomationController } from '../controllers/googlePostAutomationController.js';
import { resolveGooglePostScope } from '../services/googlePostScope.js';
import { calculateGooglePostScheduleStatus } from '../services/googlePostGenerationScheduler.js';

const workspace = new mongoose.Types.ObjectId('507f1f77bcf86cd799439801');
const user = new mongoose.Types.ObjectId('507f1f77bcf86cd799439802');
const connection = new mongoose.Types.ObjectId('507f1f77bcf86cd799439803');
const req = (body = {}, query = {}, role = 'business_owner') => ({ user: { _id: user }, tenant: { businessId: workspace, role }, body, query });
const res = () => ({ statusCode: 200, value: null, status(n) { this.statusCode = n; return this; }, json(v) { this.value = v; return this; } });

test('disabling automatic publishing cancels only future recurring weekly operations and their actions', async () => {
  const operation = { _id: 'weekly-operation', version: 2 };
  const operationCalls = [];
  const actionCalls = [];
  const instagramCalls = [];
  const operationModel = {
    find: () => ({ select() { return this; }, lean: async () => [operation] }),
    findOneAndUpdate: (filter, update) => { operationCalls.push({ filter, update }); return { lean: async () => ({ ...operation, version: 3 }) }; },
  };
  const scheduledActionModel = { updateOne: async (filter, update) => actionCalls.push({ filter, update }) };
  const instagramPublicationModel = { updateOne: async (filter, update) => instagramCalls.push({ filter, update }) };
  operation.instagramPublication = 'instagram-publication';
  await cancelFutureWeeklyPublicationOperations({ workspace, googleConnection: connection, accountId: 'account', locationId: 'location' }, { operationModel, scheduledActionModel, instagramPublicationModel, connectionState: 1 });
  assert.equal(operationCalls.length, 1);
  assert.equal(operationCalls[0].filter.status.$in.includes('QUEUED'), true);
  assert.equal(operationCalls[0].update.$set.errorReason, 'automatic_publishing_disabled');
  assert.equal(actionCalls.length, 1);
  assert.equal(actionCalls[0].update.$set.status, 'CANCELLED');
  assert.equal(instagramCalls.length, 1);
  assert.equal(instagramCalls[0].update.$set.status, 'CANCELLED');
});

test('Google Posts settings defaults are disabled and suggestions-only', async (t) => {
  t.mock.method(GooglePostAutomationSettings, 'findOne', () => ({ lean: async () => null }));
  t.mock.method(GooglePostAutomationSettings, 'findOneAndUpdate', () => ({ lean: async () => ({ workspace, automaticPostsEnabled: false, postMode: 'SUGGESTIONS_ONLY', consentStatus: 'NOT_GRANTED' }) }));
  const out = res(); await createGooglePostAutomationController().get(req(), out);
  assert.equal(out.value.settings.automaticPostsEnabled, false); assert.equal(out.value.settings.postMode, 'SUGGESTIONS_ONLY');
});

test('first target-scoped GET creates defaults and recovers a workspace duplicate-key race', async (t) => {
  t.mock.method(GoogleConnection, 'findOne', () => ({ select: () => ({ lean: async () => ({ _id: connection }) }) }));
  t.mock.method(GoogleLocationLink, 'findOne', () => ({ lean: async () => ({ _id: 'link' }) }));
  t.mock.method(GooglePostAutomationSettings, 'findOne', () => ({ lean: async () => null }));
  let attempts = 0;
  t.mock.method(GooglePostAutomationSettings, 'findOneAndUpdate', (filter, update) => ({
    lean: async () => {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error('duplicate key'), { code: 11000 });
      return { ...filter, ...update.$set, automaticPostsEnabled: false, postMode: 'SUGGESTIONS_ONLY' };
    },
  }));
  const out = res();
  await createGooglePostAutomationController().get(req({}, { connectionId: connection, accountId: 'accounts/a', locationId: 'locations/l' }), out);
  assert.equal(out.statusCode, 200);
  assert.equal(out.value.settings.automaticPostsEnabled, false);
  assert.equal(out.value.settings.postMode, 'SUGGESTIONS_ONLY');
  assert.equal(attempts, 2);
});

test('exact production-shaped GET does not use conflicting upsert operators', async (t) => {
  t.mock.method(GoogleConnection, 'findOne', () => ({ select: () => ({ lean: async () => ({ _id: connection }) }) }));
  t.mock.method(GoogleLocationLink, 'findOne', () => ({ lean: async () => ({ _id: 'link' }) }));
  t.mock.method(GooglePostAutomationSettings, 'findOne', () => ({ lean: async () => null }));
  let update;
  t.mock.method(GooglePostAutomationSettings, 'findOneAndUpdate', (filter, value) => { update = { filter, value }; return { lean: async () => ({ ...filter, ...value.$set, timezone: 'UTC' }) }; });
  const out = res();
  await createGooglePostAutomationController().get(req({}, { businessId: String(workspace), connectionId: String(connection), accountId: '110438283449114146023', locationId: '931040112113679955' }), out);
  assert.equal(out.statusCode, 200);
  assert.deepEqual(update.filter, { workspace });
  assert.deepEqual(update.value.$setOnInsert, { workspace });
  assert.equal(update.value.$set.googleConnection, String(connection));
  assert.equal(update.value.$set.accountId, '110438283449114146023');
  assert.equal(update.value.$set.locationId, '931040112113679955');
});

test('MongoDB conflict errors are sanitized instead of exposing numeric provider codes', async (t) => {
  t.mock.method(GooglePostAutomationSettings, 'findOne', () => ({ lean: async () => null }));
  t.mock.method(GooglePostAutomationSettings, 'findOneAndUpdate', () => ({ lean: async () => { throw Object.assign(new Error('conflicting update operators'), { code: 40, name: 'MongoServerError' }); } }));
  const out = res();
  await createGooglePostAutomationController().get(req(), out);
  assert.equal(out.statusCode, 503);
  assert.equal(out.value.code, 'settings_unavailable');
  assert.equal(out.value.error, 'Google Post automation settings are temporarily unavailable.');
});

test('workspace-only GET recovers a concurrent initialization duplicate-key race', async (t) => {
  let attempts = 0;
  t.mock.method(GooglePostAutomationSettings, 'findOne', () => ({ lean: async () => null }));
  t.mock.method(GooglePostAutomationSettings, 'findOneAndUpdate', (filter, update) => ({
    lean: async () => {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error('duplicate key'), { code: 11000 });
      return { ...filter, ...update.$set, automaticPostsEnabled: false, postMode: 'SUGGESTIONS_ONLY' };
    },
  }));
  const out = res();
  await createGooglePostAutomationController().get(req(), out);
  assert.equal(out.statusCode, 200);
  assert.equal(out.value.settings.postMode, 'SUGGESTIONS_ONLY');
  assert.equal(attempts, 2);
});

test('existing target-scoped GET is strictly read-only and preserves settings target', async (t) => {
  const existing = { workspace, googleConnection: connection, accountId: 'existing-account', locationId: 'existing-location', postMode: 'AUTOMATIC', automaticPostsEnabled: true, consentStatus: 'GRANTED', timezone: 'Asia/Kolkata' };
  t.mock.method(GoogleConnection, 'findOne', () => ({ select: () => ({ lean: async () => ({ _id: connection }) }) }));
  t.mock.method(GoogleLocationLink, 'findOne', () => ({ lean: async () => ({ _id: 'link' }) }));
  t.mock.method(GooglePostAutomationSettings, 'findOne', (filter) => ({ lean: async () => filter.accountId === 'requested-account' ? null : existing }));
  t.mock.method(GooglePostAutomationSettings, 'findOneAndUpdate', () => { throw new Error('GET must not write settings'); });
  const out = res();
  await createGooglePostAutomationController().get(req({}, { connectionId: connection, accountId: 'requested-account', locationId: 'requested-location' }), out);
  assert.equal(out.statusCode, 200);
  assert.equal(out.value.settings.googleConnection, connection);
  assert.equal(out.value.settings.accountId, 'existing-account');
  assert.equal(out.value.settings.postMode, 'AUTOMATIC');
});

test('settings update validates and persists calendar fields', async (t) => {
  t.mock.method(GoogleConnection, 'findOne', () => ({ select: () => ({ lean: async () => ({ _id: connection }) }) }));
  t.mock.method(GoogleLocationLink, 'findOne', () => ({ lean: async () => ({ _id: 'link' }) }));
  t.mock.method(GooglePostAutomationSettings, 'findOne', () => ({ lean: async () => ({ consentStatus: 'NOT_GRANTED' }) }));
  let saved;
  t.mock.method(GooglePostAutomationSettings, 'findOneAndUpdate', (filter, update) => { saved = { filter, update }; return { lean: async () => ({ ...filter, ...update.$set }) }; });
  const out = res();
  await createGooglePostAutomationController().update(req({ postingFrequency: 'WEEKLY', preferredPostingDays: [1, 4], preferredPostingTimes: ['09:30', '18:00'], timezone: 'Asia/Calcutta', enabledContentCategories: ['wellness'], connectionId: connection, accountId: 'a', locationId: 'l' }), out);
  assert.equal(out.statusCode, 200);
  assert.equal(saved.update.$set.timezone, 'Asia/Calcutta');
  assert.deepEqual(saved.update.$set.preferredPostingDays, [1, 4]);
  assert.deepEqual(saved.update.$set.preferredPostingTimes, ['09:30', '18:00']);
});

test('first-time settings save creates the workspace record safely', async (t) => {
  t.mock.method(GoogleConnection, 'findOne', () => ({ select: () => ({ lean: async () => ({ _id: connection }) }) }));
  t.mock.method(GoogleLocationLink, 'findOne', () => ({ lean: async () => ({ _id: 'link' }) }));
  t.mock.method(GooglePostAutomationSettings, 'findOne', () => ({ lean: async () => null }));
  let saved;
  t.mock.method(GooglePostAutomationSettings, 'findOneAndUpdate', (filter, update) => { saved = { filter, update }; return { lean: async () => ({ ...filter, ...update.$set, postingFrequency: 'WEEKLY', timezone: 'Asia/Kolkata' }) }; });
  const out = res();
  await createGooglePostAutomationController().update(req({ postingFrequency: 'WEEKLY', timezone: 'Asia/Kolkata', preferredPostingTimes: ['15:12'], connectionId: connection, accountId: 'a', locationId: 'l' }), out);
  assert.equal(out.statusCode, 200);
  assert.deepEqual(saved.filter, { workspace });
  assert.equal(saved.update.$set.timezone, 'Asia/Kolkata');
});

test('settings persistence accepts Asia/Kolkata and UTC timezones', async (t) => {
  t.mock.method(GoogleConnection, 'findOne', () => ({ select: () => ({ lean: async () => ({ _id: connection }) }) }));
  t.mock.method(GoogleLocationLink, 'findOne', () => ({ lean: async () => ({ _id: 'link' }) }));
  t.mock.method(GooglePostAutomationSettings, 'findOne', () => ({ lean: async () => ({ consentStatus: 'NOT_GRANTED' }) }));
  let saved;
  t.mock.method(GooglePostAutomationSettings, 'findOneAndUpdate', (_filter, update) => { saved = update.$set; return { lean: async () => ({ timezone: saved.timezone }) }; });
  const controller = createGooglePostAutomationController();
  for (const timezone of ['Asia/Kolkata', 'UTC']) {
    const out = res();
    await controller.update(req({ timezone, connectionId: connection, accountId: 'a', locationId: 'l' }), out);
    assert.equal(out.statusCode, 200);
    assert.equal(saved.timezone, timezone);
  }
});

test('Google-only automatic settings normalize an empty Instagram connection to null', async (t) => {
  t.mock.method(GoogleConnection, 'findOne', () => ({ select: () => ({ lean: async () => ({ _id: connection }) }) }));
  t.mock.method(GoogleLocationLink, 'findOne', () => ({ lean: async () => ({ _id: 'link' }) }));
  t.mock.method(GooglePostAutomationSettings, 'findOne', () => ({ lean: async () => ({ consentStatus: 'GRANTED', consentVersion: 'v1', consentAcceptedAt: new Date(Date.now() - 1000) }) }));
  let saved;
  t.mock.method(GooglePostAutomationSettings, 'findOneAndUpdate', (_filter, update) => { saved = update.$set; return { lean: async () => ({ ...update.$set }) }; });
  const out = res();
  await createGooglePostAutomationController().update(req({ automaticPostsEnabled: true, postMode: 'AUTOMATIC', publishToGoogle: true, publishToInstagram: false, instagramConnection: '', generationLeadTimeMinutes: 15, preferredPostingDays: [2], preferredPostingTimes: ['18:00'], timezone: 'Asia/Kolkata', connectionId: connection, accountId: 'a', locationId: 'l' }), out);
  assert.equal(out.statusCode, 200);
  assert.equal(saved.instagramConnection, null);
  assert.equal(saved.publishToInstagram, false);
  assert.equal(saved.generationLeadTimeMinutes, 15);
  assert.equal(saved.timezone, 'Asia/Kolkata');
  assert.deepEqual(saved.preferredPostingDays, [2]);
  assert.deepEqual(saved.preferredPostingTimes, ['18:00']);
});

test('Instagram validation runs only when cross-posting is enabled', async (t) => {
  t.mock.method(GoogleConnection, 'findOne', () => ({ select: () => ({ lean: async () => ({ _id: connection }) }) }));
  t.mock.method(GoogleLocationLink, 'findOne', () => ({ lean: async () => ({ _id: 'link' }) }));
  t.mock.method(GooglePostAutomationSettings, 'findOne', () => ({ lean: async () => ({ consentStatus: 'NOT_GRANTED', publishToInstagram: false }) }));
  let saved;
  t.mock.method(GooglePostAutomationSettings, 'findOneAndUpdate', (_filter, update) => { saved = update.$set; return { lean: async () => ({ ...update.$set }) }; });
  const disabled = res();
  await createGooglePostAutomationController().update(req({ publishToInstagram: false, instagramConnection: '', connectionId: connection, accountId: 'a', locationId: 'l' }), disabled);
  assert.equal(disabled.statusCode, 200);
  assert.equal(saved.instagramConnection, null);
  const enabled = res();
  await createGooglePostAutomationController().update(req({ publishToInstagram: true, instagramConnection: '', connectionId: connection, accountId: 'a', locationId: 'l' }), enabled);
  assert.equal(enabled.statusCode, 400);
  assert.equal(enabled.value.code, 'instagram_connection_required');
  const instagramConnection = new mongoose.Types.ObjectId('507f1f77bcf86cd799439804');
  t.mock.method(InstagramConnection, 'findOne', () => ({ select: () => ({ lean: async () => ({ _id: instagramConnection, instagramAccountId: 'ig-account-1' }) }) }));
  const valid = res();
  await createGooglePostAutomationController().update(req({ publishToInstagram: true, instagramConnection, connectionId: connection, accountId: 'a', locationId: 'l' }), valid);
  assert.equal(valid.statusCode, 200);
  assert.equal(saved.instagramConnection, instagramConnection);
});

test('Tuesday 18:00 Asia/Kolkata is persisted and scheduled in the configured timezone', () => {
  const settings = { postingFrequency: 'WEEKLY', preferredPostingDays: [2], preferredPostingTimes: ['18:00'], timezone: 'Asia/Kolkata' };
  const now = new Date('2026-12-28T12:00:00.000Z');
  const status = calculateGooglePostScheduleStatus(settings, now, 24 * 60 * 60 * 1000);
  assert.equal(status.nextConfiguredPublicationAt.toISOString(), '2026-12-29T12:30:00.000Z');
  assert.equal(status.nextConfiguredGenerationAt.toISOString(), '2026-12-28T12:30:00.000Z');
});

test('invalid calendar values return actionable safe validation codes', async (t) => {
  t.mock.method(GoogleConnection, 'findOne', () => ({ select: () => ({ lean: async () => ({ _id: connection }) }) }));
  t.mock.method(GoogleLocationLink, 'findOne', () => ({ lean: async () => ({ _id: 'link' }) }));
  const cases = [
    [{ postingFrequency: 'DAILY' }, 'posting_frequency_invalid'],
    [{ timezone: 'Not/A_Timezone' }, 'invalid_timezone'],
    [{ preferredPostingDays: [7] }, 'posting_days_invalid'],
    [{ preferredPostingTimes: ['9:00'] }, 'posting_times_invalid'],
    [{ enabledContentCategories: [''] }, 'content_categories_invalid'],
  ];
  for (const [body, code] of cases) {
    const out = res();
    await createGooglePostAutomationController().update(req({ ...body, connectionId: connection, accountId: 'a', locationId: 'l' }), out);
    assert.equal(out.statusCode, 400);
    assert.equal(out.value.code, code);
  }
});

test('settings persistence failures return a safe actionable response', async (t) => {
  t.mock.method(GoogleConnection, 'findOne', () => ({ select: () => ({ lean: async () => ({ _id: connection }) }) }));
  t.mock.method(GoogleLocationLink, 'findOne', () => ({ lean: async () => ({ _id: 'link' }) }));
  t.mock.method(GooglePostAutomationSettings, 'findOneAndUpdate', () => ({ lean: async () => { throw new Error('private database details'); } }));
  const out = res();
  await createGooglePostAutomationController().get(req({}, { connectionId: connection, accountId: 'a', locationId: 'l' }), out);
  assert.equal(out.statusCode, 503);
  assert.equal(out.value.error, 'Google Post automation settings are temporarily unavailable.');
  assert.equal(out.value.error.includes('private'), false);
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
  const enabled = res(); await c.update(req({ automaticPostsEnabled: true, preferredPostingDays: [1], preferredPostingTimes: ['10:00'], connectionId: connection, accountId: 'a', locationId: 'l' }), enabled); assert.equal(enabled.value.settings.automaticPostsEnabled, true);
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
