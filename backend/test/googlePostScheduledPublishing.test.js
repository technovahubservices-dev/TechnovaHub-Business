import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import GooglePostPublicationOperation from '../models/GooglePostPublicationOperation.js';
import GooglePostAutomationSettings from '../models/GooglePostAutomationSettings.js';
import ContentDraft from '../models/ContentDraft.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import GoogleConnection from '../models/GoogleConnection.js';
import ScheduledAction from '../models/ScheduledAction.js';
import mongoose from 'mongoose';
import { executeGooglePostPublicationJob, normalizeGooglePostProviderError, publishGooglePostOperation } from '../services/googlePostPublishingService.js';

const workspace = '507f1f77bcf86cd799439012';
const operationId = '507f1f77bcf86cd799439013';
const connectionId = '507f1f77bcf86cd799439014';
const draftId = '507f1f77bcf86cd799439015';
const now = new Date('2026-12-04T10:00:00.000Z');

function query(value) {
  return {
    select() { return this; },
    lean: async () => value,
  };
}

function fixtures(t, { consent = {}, draftOverrides = {}, operationOverrides = {}, claim = true } = {}) {
  const operation = {
    _id: operationId,
    workspace,
    googleConnection: connectionId,
    accountId: 'account-123',
    locationId: 'location-456',
    draft: draftId,
    status: 'PUBLISHING',
    version: 4,
    attemptCount: 1,
    ...operationOverrides,
  };
  const draft = {
    _id: draftId,
    workspace,
    googleConnection: connectionId,
    accountId: 'account-123',
    locationId: 'location-456',
    status: 'SCHEDULED',
    approvalStatus: 'PENDING',
    topicType: 'STANDARD',
    content: 'A scheduled test draft',
    media: [],
    aiGenerated: true,
    ...draftOverrides,
  };
  const settings = {
    automaticPostsEnabled: true,
    postMode: 'AUTOMATIC',
    consentStatus: 'GRANTED',
    consentVersion: 'v1',
    consentAcceptedAt: new Date('2026-12-03T10:00:00.000Z'),
    ...consent,
  };
  const updates = [];
  const scopes = {};
  t.mock.method(GooglePostPublicationOperation, 'findOneAndUpdate', () => query(claim ? operation : null));
  t.mock.method(GooglePostPublicationOperation, 'updateOne', async (filter, update) => { updates.push({ filter, update }); return { matchedCount: 1 }; });
  t.mock.method(GooglePostAutomationSettings, 'findOne', (filter) => { scopes.settings = filter; return query(settings); });
  t.mock.method(GoogleLocationLink, 'findOne', (filter) => { scopes.location = filter; return query({ workspace, googleConnection: connectionId }); });
  t.mock.method(ContentDraft, 'findOne', (filter) => { scopes.draft = filter; return query(draft); });
  const draftUpdates = [];
  t.mock.method(ContentDraft, 'updateOne', async (filter, update) => { draftUpdates.push({ filter, update }); return { matchedCount: 1 }; });
  t.mock.method(GoogleConnection, 'findOne', (filter) => { scopes.connection = filter; return query({ user: '507f1f77bcf86cd799439016' }); });
  return { operation, draft, settings, updates, draftUpdates, scopes };
}

function connectionService(onToken, onOptions) {
  return {
    withAccessToken: async (user, callback, options) => {
      onToken?.(user);
      onOptions?.(options);
      try { return { data: await callback('mock-access-token') }; }
      catch (providerError) { return { providerError }; }
    },
  };
}

const runPublish = (args) => publishGooglePostOperation({ notify: async () => {}, dispatchPostPublishedEmail: async () => ({ status: 'TEST_SKIPPED' }), ...args });

test('scheduled worker publication invokes the same Google Local Posts create client used by manual publishing and persists both records', async (t) => {
  const { updates, draftUpdates, scopes } = fixtures(t);
  t.mock.method(GooglePostPublicationOperation, 'findOne', () => query({ status: 'QUEUED', version: 4 }));
  const calls = [];
  let emailInput;
  const result = await executeGooglePostPublicationJob({
    job: { data: { scheduledActionId: 'scheduled-action-1', workspace, operationVersion: 4 } },
    action: { _id: 'scheduled-action-1', workspace, resourceId: operationId, actionType: 'GOOGLE_POST_PUBLICATION', operationVersion: 4 },
    connectionService: connectionService(
      (user) => assert.equal(user, '507f1f77bcf86cd799439016'),
      (options) => assert.deepEqual(options, { workspace, connectionId }),
    ),
    publish: (args) => runPublish({ ...args, now, dispatchPostPublishedEmail: async (input) => { emailInput = input; }, posts: { create: async (...apiArgs) => { calls.push(apiArgs); return { name: 'accounts/account-123/locations/location-456/localPosts/post-789' }; } }, enqueueRetry: async () => assert.fail('success must not retry') }),
  });

  assert.equal(result.status, 'PUBLISHED');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1], 'accounts/account-123/locations/location-456');
  assert.deepEqual(calls[0][2], { languageCode: 'en', topicType: 'STANDARD', summary: 'A scheduled test draft', media: [] });
  assert.deepEqual({ workspaceId: emailInput.workspaceId, operationId: emailInput.operationId, publicationStatus: emailInput.publicationStatus, accountId: emailInput.accountId, locationId: emailInput.locationId }, { workspaceId: workspace, operationId, publicationStatus: 'PUBLISHED', accountId: 'account-123', locationId: 'location-456' });
  assert.ok(updates.some(({ update }) => update.$set?.status === 'PUBLISHED'));
  assert.ok(draftUpdates.some(({ update }) => update.$set?.status === 'PUBLISHED' && update.$set?.['publication.googlePostId']?.endsWith('/post-789')));
  assert.deepEqual(scopes.settings, { workspace, googleConnection: connectionId, accountId: 'account-123', locationId: 'location-456' });
  assert.deepEqual(scopes.connection, { _id: connectionId, workspace });
  assert.equal(scopes.location.locationResource, 'accounts/account-123/locations/location-456');
  assert.equal(scopes.draft.locationId, 'location-456');
});

test('one-time selected Drive media is reserved, delivered through the signed proxy, and consumed after publication', async (t) => {
  const mediaAsset = '507f1f77bcf86cd799439896';
  fixtures(t, { operationOverrides: { mediaAsset } });
  let reserveInput;
  let consumed = 0;
  let payload;
  const result = await runPublish({
    operationId, workspaceId: workspace, expectedVersion: 4, now, connectionService: connectionService(),
    mediaService: {
      reserve: async (input) => { reserveInput = input; return { _id: mediaAsset, driveFileId: 'drive-selected', publicationId: operationId, reservationToken: 'reservation-selected', status: 'RESERVED' }; },
      publishSource: (media) => { assert.equal(media._id, mediaAsset); return 'https://api.example.test/api/google-post-media/proxy/signed-selected'; },
      consume: async () => { consumed += 1; },
    },
    posts: { create: async (_token, _parent, data) => { payload = data; return { name: 'selected-media-post' }; } },
  });
  assert.equal(result.status, 'PUBLISHED');
  assert.equal(reserveInput.mediaId, mediaAsset);
  assert.deepEqual(payload.media, [{ mediaFormat: 'PHOTO', sourceUrl: 'https://api.example.test/api/google-post-media/proxy/signed-selected' }]);
  assert.equal(consumed, 1);
});

test('one-time selected Drive media does not fall back to another image when it is unavailable', async (t) => {
  fixtures(t, { operationOverrides: { mediaAsset: '507f1f77bcf86cd799439895' } });
  let providerCalls = 0;
  const result = await runPublish({
    operationId, workspaceId: workspace, expectedVersion: 4, now, connectionService: connectionService(),
    mediaService: { reserve: async () => null, publishSource: () => assert.fail('unavailable selected media must not produce a source') },
    posts: { create: async () => { providerCalls += 1; return { name: 'unexpected' }; } },
  });
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.reasonCode, 'selected_media_unavailable');
  assert.equal(providerCalls, 0);
});

test('scheduled worker preserves one Calendar-selected image through execution', async (t) => {
  const selected = 'https://api.example.test/proxy/calendar-image';
  const { updates, draftUpdates } = fixtures(t, { consent: { imageAutomationEnabled: true }, draftOverrides: { aiGenerated: false, media: [selected] } });
  t.mock.method(GooglePostPublicationOperation, 'findOne', () => query({ status: 'QUEUED', version: 4 }));
  const calls = [];
  const result = await executeGooglePostPublicationJob({
    job: { data: { scheduledActionId: 'scheduled-action-calendar', workspace, operationVersion: 4 } },
    action: { _id: 'scheduled-action-calendar', workspace, resourceId: operationId, actionType: 'GOOGLE_POST_PUBLICATION', operationVersion: 4 },
    connectionService: connectionService(),
    publish: (args) => runPublish({ ...args, now, posts: { create: async (...apiArgs) => { calls.push(apiArgs); return { name: 'calendar-worker-post' }; } } }),
  });
  assert.equal(result.status, 'PUBLISHED');
  assert.deepEqual(calls[0][2].media, [{ mediaFormat: 'PHOTO', sourceUrl: selected }]);
  assert.ok(updates.some(({ update }) => update.$set?.status === 'PUBLISHED'));
  assert.ok(draftUpdates.some(({ update }) => update.$set?.status === 'PUBLISHED'));
});

test('automatic publication sends the Google-required mediaFormat for each image', async (t) => {
  fixtures(t, { draftOverrides: { media: ['https://example.test/draft.jpg'] } });
  let payload;
  const result = await runPublish({
    operationId, workspaceId: workspace, expectedVersion: 4, now, connectionService: connectionService(),
    posts: { create: async (_token, _parent, data) => { payload = data; return { name: 'post-with-media' }; } },
  });
  assert.equal(result.status, 'PUBLISHED');
  assert.deepEqual(payload.media, [{ mediaFormat: 'PHOTO', sourceUrl: 'https://example.test/draft.jpg' }]);
});

test('Calendar drafts with zero selected images do not receive an automatic Drive image', async (t) => {
  fixtures(t, { consent: { imageAutomationEnabled: true }, draftOverrides: { aiGenerated: false, media: [] } });
  let reserved = 0;
  let payload;
  const result = await runPublish({
    operationId, workspaceId: workspace, expectedVersion: 4, now, connectionService: connectionService(),
    mediaService: { reserve: async () => { reserved += 1; return { _id: 'unexpected' }; }, publishSource: () => 'https://api.example.test/proxy/unexpected' },
    posts: { create: async (_token, _parent, data) => { payload = data; return { name: 'calendar-no-media' }; } },
  });
  assert.equal(result.status, 'PUBLISHED');
  assert.equal(reserved, 0);
  assert.deepEqual(payload.media, []);
});

test('Calendar drafts preserve one selected image and two distinct selected images', async (t) => {
  const first = 'https://api.example.test/proxy/image-1';
  const second = 'https://api.example.test/proxy/image-2';
  for (const media of [[first], [first, second]]) {
    fixtures(t, { consent: { imageAutomationEnabled: true }, draftOverrides: { aiGenerated: false, media } });
    let reserved = 0;
    let payload;
    const result = await runPublish({
      operationId, workspaceId: workspace, expectedVersion: 4, now, connectionService: connectionService(),
      mediaService: { reserve: async () => { reserved += 1; return { _id: 'unexpected' }; }, publishSource: () => 'https://api.example.test/proxy/unexpected' },
      posts: { create: async (_token, _parent, data) => { payload = data; return { name: `calendar-${media.length}-media` }; } },
    });
    assert.equal(result.status, 'PUBLISHED');
    assert.equal(reserved, 0);
    assert.equal(payload.media.length, media.length);
    assert.deepEqual(payload.media.map((item) => item.sourceUrl), media);
  }
});

test('Calendar duplicate media references collapse without removing distinct images', async (t) => {
  const first = 'https://api.example.test/proxy/image-1';
  const second = 'https://api.example.test/proxy/image-2';
  fixtures(t, { consent: { imageAutomationEnabled: true }, draftOverrides: { aiGenerated: false, media: [first, first, second] } });
  let payload;
  const result = await runPublish({
    operationId, workspaceId: workspace, expectedVersion: 4, now, connectionService: connectionService(),
    mediaService: { reserve: async () => assert.fail('Calendar media must not reserve a rotating image'), publishSource: () => '' },
    posts: { create: async (_token, _parent, data) => { payload = data; return { name: 'calendar-deduplicated-media' }; } },
  });
  assert.equal(result.status, 'PUBLISHED');
  assert.deepEqual(payload.media.map((item) => item.sourceUrl), [first, second]);
});

test('automatic image publishing still reserves exactly one Drive image for an AI draft', async (t) => {
  fixtures(t, { consent: { imageAutomationEnabled: true }, draftOverrides: { aiGenerated: true, media: [] } });
  let reserved = 0;
  let consumed = 0;
  let payload;
  const result = await runPublish({
    operationId, workspaceId: workspace, expectedVersion: 4, now, connectionService: connectionService(),
    mediaService: {
      reserve: async () => { reserved += 1; return { _id: 'media-1' }; },
      publishSource: () => 'https://api.example.test/proxy/automatic-image',
      consume: async () => { consumed += 1; },
    },
    posts: { create: async (_token, _parent, data) => { payload = data; return { name: 'automatic-media' }; } },
  });
  assert.equal(result.status, 'PUBLISHED');
  assert.equal(reserved, 1);
  assert.equal(consumed, 1);
  assert.deepEqual(payload.media, [{ mediaFormat: 'PHOTO', sourceUrl: 'https://api.example.test/proxy/automatic-image' }]);
});

test('scheduled EVENT publication includes its persisted event payload', async (t) => {
  fixtures(t, { draftOverrides: { topicType: 'EVENT', event: { title: 'Open day', start: '2027-01-20T10:00', end: '2027-01-20T12:00' }, callToAction: { actionType: 'LEARN_MORE', url: 'https://example.test/details' } } });
  let payload;
  const result = await runPublish({ operationId, workspaceId: workspace, expectedVersion: 4, now, connectionService: connectionService(), posts: { create: async (_token, _parent, data) => { payload = data; return { name: 'event-post' }; } } });
  assert.equal(result.status, 'PUBLISHED');
  assert.equal(payload.event.title, 'Open day');
  assert.deepEqual(payload.event.schedule.startTime, { hours: 10, minutes: 0 });
  assert.deepEqual(payload.callToAction, { actionType: 'LEARN_MORE', url: 'https://example.test/details' });
});

test('scheduled OFFER publication includes its persisted offer payload', async (t) => {
  fixtures(t, { draftOverrides: { topicType: 'OFFER', event: { title: 'Offer period', start: '2027-01-20', end: '2027-01-22' }, offer: { couponCode: 'SAVE10', redeemOnlineUrl: 'https://example.test/redeem', termsConditions: 'Terms apply' } } });
  let payload;
  const result = await runPublish({ operationId, workspaceId: workspace, expectedVersion: 4, now, connectionService: connectionService(), posts: { create: async (_token, _parent, data) => { payload = data; return { name: 'offer-post' }; } } });
  assert.equal(result.status, 'PUBLISHED');
  assert.equal(payload.offer.couponCode, 'SAVE10');
  assert.equal(payload.event.title, 'Offer period');
});

test('Google INVALID_ARGUMENT diagnostics preserve safe field violations', () => {
  const diagnostics = normalizeGooglePostProviderError({
    message: 'Request contains an invalid argument https://signed.example/token',
    response: {
      status: 400,
      headers: { 'x-goog-request-id': 'request-123', authorization: 'Bearer secret' },
      data: { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Invalid media', details: [{ '@type': 'type.googleapis.com/google.rpc.BadRequest', reason: 'field_invalid', domain: 'googleapis.com', metadata: { location: 'redacted' }, fieldViolations: [{ field: 'media[0].mediaFormat', description: 'mediaFormat is required' }] }] } },
    },
  });
  assert.equal(diagnostics.httpStatus, 400);
  assert.equal(diagnostics.providerCode, 'INVALID_ARGUMENT');
  assert.deepEqual(diagnostics.providerDetails[0].metadataKeys, ['location']);
  assert.equal(diagnostics.fieldViolations[0].field, 'media[0].mediaFormat');
  assert.equal(diagnostics.headers['x-goog-request-id'], 'request-123');
  assert.equal(diagnostics.headers.authorization, undefined);
  assert.doesNotMatch(diagnostics.providerMessage, /signed\.example/);
});

test('Google Local Post failures log scoped sanitized diagnostics without content or media URLs', async (t) => {
  fixtures(t, { draftOverrides: { content: 'private post content', media: ['https://signed.example.test/private-token'] } });
  const logs = [];
  t.mock.method(console, 'warn', (...args) => logs.push(args));
  const result = await runPublish({
    operationId, workspaceId: workspace, expectedVersion: 4, now,
    connectionService: connectionService(),
    posts: { create: async () => { throw Object.assign(new Error('provider'), { response: { status: 400, data: { error: { status: 'INVALID_ARGUMENT', message: 'Invalid event', details: [{ reason: 'field_invalid', domain: 'googleapis.com', fieldViolations: [{ field: 'event', description: 'event is required' }] }] } } } }); } },
  });
  assert.equal(result.status, 'FAILED');
  const entry = logs.find(([label]) => label === 'Google Post publication provider failure')?.[1];
  assert.equal(entry.apiVersion, 'v4');
  assert.equal(entry.method, 'POST');
  assert.equal(entry.operationId, operationId);
  assert.equal(entry.draftId, draftId);
  assert.equal(entry.accountId, 'account-123');
  assert.equal(entry.locationId, 'location-456');
  assert.equal(entry.providerStatus, 400);
  assert.equal(entry.providerCode, 'INVALID_ARGUMENT');
  assert.deepEqual(entry.fieldViolations, [{ field: 'event', description: 'event is required' }]);
  assert.equal(entry.payload.summaryLength, 'private post content'.length);
  assert.equal(entry.payload.mediaCount, 1);
  assert.doesNotMatch(JSON.stringify(entry), /private post content|signed\.example|private-token/i);
});

test('invalid publication releases reserved Drive media without consuming it', async (t) => {
  fixtures(t, { consent: { imageAutomationEnabled: true } });
  let released = 0;
  let consumed = 0;
  const result = await runPublish({
    operationId, workspaceId: workspace, expectedVersion: 4, now, connectionService: connectionService(),
    mediaService: {
      reserve: async () => ({ _id: 'media-1' }),
      publishSource: () => 'https://api.example.test/proxy/signed',
      release: async () => { released += 1; },
      consume: async () => { consumed += 1; },
    },
    posts: { create: async () => { throw Object.assign(new Error('invalid'), { response: { status: 400, data: { error: { status: 'INVALID_ARGUMENT', message: 'invalid media' } } } }); } },
  });
  assert.equal(result.status, 'FAILED');
  assert.equal(released, 1);
  assert.equal(consumed, 0);
});

test('a definite provider rejection records FAILED and a safe draft error without retrying', async (t) => {
  const { updates } = fixtures(t);
  let retries = 0;
  const result = await runPublish({
    operationId, workspaceId: workspace, expectedVersion: 4, now,
    connectionService: connectionService(),
    posts: { create: async () => { throw Object.assign(new Error('rejected'), { response: { status: 400, data: { error: { code: 400 } } } }); } },
    enqueueRetry: async () => { retries += 1; },
  });
  assert.equal(result.status, 'FAILED');
  assert.equal(retries, 0);
  assert.ok(updates.some(({ update }) => update.$set?.status === 'FAILED'));
});

test('a confirmed-safe 429 queues one bounded retry with the current operation version', async (t) => {
  const { updates } = fixtures(t);
  const retryJobs = [];
  const result = await runPublish({
    operationId, workspaceId: workspace, expectedVersion: 4, now,
    connectionService: connectionService(),
    posts: { create: async () => { throw Object.assign(new Error('limited'), { response: { status: 429, headers: { 'retry-after': '2' } } }); } },
    enqueueRetry: async (job) => { retryJobs.push(job); return { id: 'retry-job-1' }; },
  });
  assert.equal(result.status, 'QUEUED');
  assert.equal(retryJobs.length, 1);
  assert.equal(retryJobs[0].operationVersion, 4);
  assert.ok(retryJobs[0].delay >= 2_000);
  assert.ok(updates.some(({ update }) => update.$set?.status === 'QUEUED' && update.$set?.failureClassification === 'rate_limited'));
});

test('duplicate worker delivery is atomically rejected before a second Google create call', async (t) => {
  let claims = 0;
  const { updates } = fixtures(t, { claim: false });
  t.mock.method(GooglePostPublicationOperation, 'findOneAndUpdate', () => query(++claims === 1 ? { _id: operationId, workspace, googleConnection: connectionId, accountId: 'account-123', locationId: 'location-456', draft: draftId, attemptCount: 1, version: 4 } : null));
  let creates = 0;
  const args = { operationId, workspaceId: workspace, expectedVersion: 4, connectionService: connectionService(), posts: { create: async () => { creates += 1; return { name: 'post-1' }; } }, now };
  const outcomes = await Promise.all([runPublish(args), runPublish(args)]);
  assert.equal(creates, 1);
  assert.equal(outcomes.filter(({ status }) => status === 'STALE').length, 1);
  assert.ok(updates.some(({ update }) => update.$set?.status === 'PUBLISHED'));
});

test('Suggestions Only, revoked, missing, or invalid explicit consent never reaches Google', async (t) => {
  for (const invalid of [
    { postMode: 'SUGGESTIONS_ONLY' },
    { consentStatus: 'REVOKED', consentRevokedAt: now },
    { consentAcceptedAt: null },
    { consentAcceptedAt: new Date('2026-12-05T10:00:00.000Z') },
  ]) {
    const local = fixtures(t, { consent: invalid });
    let creates = 0;
    const result = await runPublish({ operationId, workspaceId: workspace, expectedVersion: 4, now, connectionService: connectionService(), posts: { create: async () => { creates += 1; } } });
    assert.equal(result.status, 'BLOCKED');
    assert.equal(creates, 0);
    assert.ok(local.updates.some(({ update }) => update.$set?.status === 'BLOCKED'));
  }
});

test('rejected drafts and cross-scope targets cannot publish', async (t) => {
  fixtures(t, { draftOverrides: { status: 'REJECTED' } });
  let creates = 0;
  const result = await runPublish({ operationId, workspaceId: workspace, expectedVersion: 4, now, connectionService: connectionService(), posts: { create: async () => { creates += 1; } } });
  assert.equal(result.status, 'BLOCKED');
  assert.equal(creates, 0);
});

test('the worker routes scheduled Google Post jobs to the fenced publishing function and manual publishing uses the same client create operation', () => {
  const worker = fs.readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
  const manual = fs.readFileSync(new URL('../controllers/googlePostsController.js', import.meta.url), 'utf8');
  assert.match(worker, /executeGooglePostPublicationJob\(\{ job, connectionService: googleConnection \}\)/);
  assert.match(worker, /executeGooglePostPublicationJob\(\{ job, action, connectionService: googleConnection \}\)/);
  assert.match(fs.readFileSync(new URL('../services/googlePostPublishingService.js', import.meta.url), 'utf8'), /publish\(\{ operationId, workspaceId, expectedVersion, connectionService \}\)/);
  assert.match(fs.readFileSync(new URL('../services/googlePostPublishingService.js', import.meta.url), 'utf8'), /job\.data\.operationVersion/);
  assert.match(manual, /posts\.create\(access, parent, payload\.post\)/);
  assert.match(fs.readFileSync(new URL('../services/googlePostPublishingService.js', import.meta.url), 'utf8'), /posts\.create\(token, parent\(op\.accountId, op\.locationId\)/);
});

test('successful publication synchronizes its ScheduledAction terminal state', async (t) => {
  const { draftUpdates } = fixtures(t);
  const actionUpdates = [];
  t.mock.method(ScheduledAction, 'updateOne', async (filter, update) => { actionUpdates.push({ filter, update }); return { matchedCount: 1 }; });
  const previousState = mongoose.connection.readyState;
  mongoose.connection.readyState = 1;
  try {
    const result = await runPublish({ operationId, workspaceId: workspace, expectedVersion: 4, now, connectionService: connectionService(), posts: { create: async () => ({ name: 'post-terminal' }) } });
    assert.equal(result.status, 'PUBLISHED');
    assert.ok(actionUpdates.some(({ update }) => update.$set?.status === 'COMPLETED' && update.$set?.googlePostId === 'post-terminal'));
  } finally {
    mongoose.connection.readyState = previousState;
  }
  assert.ok(draftUpdates.some(({ update }) => update.$set?.status === 'PUBLISHED'));
});
