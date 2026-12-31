import test from 'node:test';
import assert from 'node:assert/strict';
import { createWeeklyAutomationTestPublicationSchedule, runOneTimeGooglePostScheduleRecovery } from '../services/googlePostOneTimeScheduleService.js';

const identity = {
  workspace: '507f1f77bcf86cd799439801',
  googleConnection: '507f1f77bcf86cd799439802',
  accountId: 'account-1',
  locationId: 'location-1',
  createdBy: '507f1f77bcf86cd799439803',
};

test('weekly automation test publication is a separate deterministic five-minute schedule', async () => {
  let created;
  const scheduleModel = {
    findOne: () => ({ lean: async () => null }),
    create: async (value) => { created = { ...value, _id: 'schedule-1' }; return created; },
  };
  const draft = { _id: 'draft-1', topicType: 'STANDARD', mediaAsset: 'media-1' };
  const publicationAt = new Date('2027-01-01T00:05:00.000Z');
  const result = await createWeeklyAutomationTestPublicationSchedule({ ...identity, draft, publicationAt, timezone: 'UTC', scheduleModel });
  assert.equal(result.deduplicated, false);
  assert.equal(created.draft, draft._id);
  assert.equal(created.status, 'DRAFT_READY');
  assert.equal(created.publicationAt.toISOString(), publicationAt.toISOString());
  assert.match(created.idempotencyKey, /^weekly-automation-test:v1:/);
  assert.equal(created.mediaAsset, 'media-1');
});

test('repeated weekly automation test scheduling deduplicates the same draft and does not create another publication', async () => {
  let createCalls = 0;
  const existing = { _id: 'schedule-1', status: 'DRAFT_READY' };
  const scheduleModel = {
    findOne: () => ({ lean: async () => existing }),
    create: async () => { createCalls += 1; throw new Error('must not create'); },
  };
  const result = await createWeeklyAutomationTestPublicationSchedule({ ...identity, draft: { _id: 'draft-1', topicType: 'STANDARD' }, publicationAt: new Date('2027-01-01T00:05:00.000Z'), timezone: 'UTC', scheduleModel });
  assert.equal(result.deduplicated, true);
  assert.equal(result.schedule._id, existing._id);
  assert.equal(createCalls, 0);
});

test('authorized weekly test auto-eligibilizes validated generated media and returns independent Google and Instagram scheduling results', async () => {
  const draft = { _id: 'draft-1', workspace: identity.workspace, googleConnection: identity.googleConnection, accountId: identity.accountId, locationId: identity.locationId, topicType: 'STANDARD', content: 'Validated test caption', mediaAsset: 'media-1', approvalStatus: 'PENDING', scheduledAt: new Date(Date.now() + 60_000) };
  const schedule = { _id: 'schedule-1', ...identity, publicationAt: new Date(Date.now() - 60_000), generationAt: new Date(Date.now() - 120_000), timezone: 'UTC', category: 'STANDARD', idempotencyKey: 'weekly-automation-test:v1:deterministic', version: 1, status: 'DRAFT_READY', draft: draft._id, mediaAsset: draft.mediaAsset };
  let mediaStatus = 'PENDING_REVIEW';
  let generated = 0;
  const updates = [];
  const scheduleModel = {
    find: () => ({ sort: () => ({ limit: () => ({ lean: async () => [schedule] }) }) }),
    findOneAndUpdate: (_filter, update) => ({ lean: async () => ({ ...schedule, status: update.$set.status }) }),
    updateOne: async (_filter, update) => { updates.push(update); return { matchedCount: 1, modifiedCount: 1 }; },
  };
  const draftModel = {
    findOne: () => ({ lean: async () => draft }),
    updateOne: async (_filter, update) => { updates.push(update); return { matchedCount: 1 }; },
  };
  const mediaModel = {
    findOne: () => ({ select: () => ({ lean: async () => ({ _id: 'media-1', status: mediaStatus, mimeType: 'image/jpeg' }) }) }),
    updateOne: async () => { mediaStatus = 'AVAILABLE'; return { matchedCount: 1, modifiedCount: 1 }; },
  };
  const operationModel = {
    findOne: () => ({ lean: async () => null }),
    create: async (input) => ({ _id: 'operation-1', ...input }),
    findOneAndUpdate: () => ({ lean: async () => ({ _id: 'operation-1', status: 'QUEUED', version: 1 }) }),
    updateOne: async () => ({ matchedCount: 1 }),
  };
  const result = await runOneTimeGooglePostScheduleRecovery({
    scheduleModel,
    draftModel,
    mediaModel,
    operationModel,
    settingsModel: { findOne: () => ({ lean: async () => ({ automaticPostsEnabled: true, postMode: 'AUTOMATIC', consentStatus: 'GRANTED', consentVersion: 'v1', consentAcceptedAt: new Date(Date.now() - 1000), publishToGoogle: true, publishToInstagram: true, instagramConnection: 'instagram-1' }) }) },
    connectionModel: { findOne: () => ({ select: () => ({ lean: async () => ({ user: identity.createdBy }) }) }) },
    generationService: { generate: async () => { generated += 1; return draft; } },
    scheduleAction: async () => ({ queueJobId: 'google-job' }),
    crossPublisher: { prepare: async () => ({ publication: { id: 'instagram-publication-1', status: 'SCHEDULED' } }) },
    mediaService: { reserve: async () => ({ _id: 'media-1' }), publishSource: () => 'https://example.test/media-1', release: async () => {} },
  });
  assert.equal(generated, 0);
  assert.equal(mediaStatus, 'AVAILABLE');
  assert.ok(updates.some((update) => update.$set?.approvalStatus === 'APPROVED'));
  assert.equal(result[0].status, 'QUEUED');
  assert.deepEqual(result[0].publicationResults.google, { status: 'QUEUED', operationId: 'operation-1' });
  assert.deepEqual(result[0].publicationResults.instagram, { status: 'SCHEDULED', publicationId: 'instagram-publication-1' });
});
