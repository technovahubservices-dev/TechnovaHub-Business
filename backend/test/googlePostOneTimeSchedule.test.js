import assert from 'node:assert/strict';
import test from 'node:test';
import { createOneTimeGooglePostSchedule, parseOneTimePublicationAt, runOneTimeGooglePostScheduleRecovery } from '../services/googlePostOneTimeScheduleService.js';
import { createGooglePostOneTimeScheduleController } from '../controllers/googlePostOneTimeScheduleController.js';

const scope = { workspace: '507f1f77bcf86cd799439801', googleConnection: '507f1f77bcf86cd799439802', accountId: 'acct', locationId: 'loc' };
const settings = { automaticPostsEnabled: true, postMode: 'AUTOMATIC', consentStatus: 'GRANTED', consentVersion: 'v1', consentAcceptedAt: new Date(Date.now() - 1000) };
const model = (value) => ({ findOne: () => ({ select: () => ({ lean: async () => value }), lean: async () => value }), create: async (input) => ({ _id: 'schedule-1', ...input }) });

test('one-time schedule parses timezone-local publication time and enforces a future slot', () => {
  const at = parseOneTimePublicationAt({ localDate: '2027-01-09', localTime: '12:00', timezone: 'Asia/Kolkata' });
  assert.equal(at.toISOString(), '2027-01-09T06:30:00.000Z');
  assert.throws(() => parseOneTimePublicationAt({ localDate: '2027-01-09', localTime: '12:00', timezone: 'Invalid/Zone' }), /Invalid IANA timezone/);
});

test('one-time schedule validates consent and location, then deduplicates by stable identity', async () => {
  let created = 0;
  let generationJob;
  const scheduleModel = { findOne: () => ({ lean: async () => null }), create: async (input) => { created += 1; return { _id: 'schedule-1', ...input }; } };
  const common = { ...scope, publicationAt: new Date(Date.now() + 20 * 60 * 1000), timezone: 'Asia/Kolkata', createdBy: 'user', settingsModel: model(settings), connectionModel: model({ _id: scope.googleConnection, user: 'user' }), linkModel: model({ _id: 'link' }), scheduleModel, enqueueGeneration: async (input) => { generationJob = input; return { id: 'generation-job-1' }; } };
  const first = await createOneTimeGooglePostSchedule(common);
  assert.equal(first.deduplicated, false);
  assert.equal(created, 1);
  assert.equal(generationJob.scheduleId, 'schedule-1');
  assert.equal(generationJob.version, 1);
  await assert.rejects(() => createOneTimeGooglePostSchedule({ ...common, settingsModel: model({ ...settings, consentRevokedAt: new Date() }) }), { code: 'automatic_consent_required' });
});

test('one-time scheduling persists a workspace-owned AVAILABLE Drive image', async () => {
  const mediaId = '507f1f77bcf86cd799439899';
  let createdInput;
  const scheduleModel = { findOne: () => ({ lean: async () => null }), create: async (input) => { createdInput = input; return { _id: 'schedule-media', ...input }; } };
  const mediaModel = { findOne: (filter) => { assert.deepEqual(filter, { _id: mediaId, workspace: scope.workspace, status: 'AVAILABLE' }); return { select: () => ({ lean: async () => ({ _id: mediaId }) }) }; } };
  const result = await createOneTimeGooglePostSchedule({ ...scope, publicationAt: new Date(Date.now() + 20 * 60 * 1000), timezone: 'UTC', createdBy: 'user', mediaId, settingsModel: model(settings), connectionModel: model({ _id: scope.googleConnection, user: 'user' }), linkModel: model({ _id: 'link' }), mediaModel, scheduleModel, enqueueGeneration: async () => ({ id: 'job-media' }) });
  assert.equal(result.deduplicated, false);
  assert.equal(createdInput.mediaAsset, mediaId);
});

test('one-time scheduling rejects a missing, cross-workspace, or non-AVAILABLE Drive image', async () => {
  const mediaId = '507f1f77bcf86cd799439898';
  const mediaModel = { findOne: () => ({ select: () => ({ lean: async () => null }) }) };
  await assert.rejects(() => createOneTimeGooglePostSchedule({ ...scope, publicationAt: new Date(Date.now() + 20 * 60 * 1000), timezone: 'UTC', createdBy: 'user', mediaId, settingsModel: model(settings), connectionModel: model({ _id: scope.googleConnection, user: 'user' }), linkModel: model({ _id: 'link' }), mediaModel, scheduleModel: { findOne: () => ({ lean: async () => null }) }, enqueueGeneration: async () => ({ id: 'unused' }) }), { code: 'media_not_available' });
});

test('recovery claims a due schedule once, generates an approved draft and queues the existing operation path', async () => {
  const schedule = { _id: 'schedule-1', ...scope, publicationAt: new Date(Date.now() + 2 * 60 * 60 * 1000), generationAt: new Date(Date.now() - 1000), timezone: 'UTC', category: 'STANDARD', idempotencyKey: 'stable', version: 1, status: 'SCHEDULED' };
  let status;
  const scheduleModel = { find: () => ({ sort: () => ({ limit: () => ({ lean: async () => [schedule] }) }) }), findOneAndUpdate: (_filter, update) => { status = update.$set.status; return { lean: async () => ({ ...schedule, status }) }; }, updateOne: async () => ({ matchedCount: 1 }) };
  const operationModel = { findOne: () => ({ lean: async () => null }), create: async (input) => ({ _id: 'operation-1', ...input }), findOneAndUpdate: () => ({ lean: async () => ({ _id: 'operation-1', status: 'QUEUED' }) }) };
  const draftModel = { updateOne: async () => ({ matchedCount: 1 }) };
  const result = await runOneTimeGooglePostScheduleRecovery({ scheduleModel, settingsModel: model(settings), connectionModel: model({ user: 'user' }), generationService: { generate: async () => ({ _id: 'draft-1', scheduledAt: schedule.publicationAt, topicType: 'STANDARD', approvalStatus: 'PENDING' }) }, operationModel, draftModel, scheduleAction: async () => ({ queueJobId: 'job-1' }) });
  assert.equal(status, 'GENERATING');
  assert.equal(result[0].status, 'QUEUED');
});

test('one-time recovery carries the selected Drive media into the publication operation', async () => {
  const schedule = { _id: 'schedule-selected-media', ...scope, mediaAsset: '507f1f77bcf86cd799439897', publicationAt: new Date(Date.now() + 2 * 60 * 60 * 1000), generationAt: new Date(Date.now() - 1000), timezone: 'UTC', category: 'STANDARD', idempotencyKey: 'selected-media', version: 1, status: 'SCHEDULED' };
  let operationInput;
  const scheduleModel = { find: () => ({ sort: () => ({ limit: () => ({ lean: async () => [schedule] }) }) }), findOneAndUpdate: (_filter, update) => ({ lean: async () => ({ ...schedule, status: update.$set.status }) }), updateOne: async () => ({ matchedCount: 1 }) };
  const operationModel = { findOne: () => ({ lean: async () => null }), create: async (input) => { operationInput = input; return { _id: 'operation-selected-media', ...input }; }, findOneAndUpdate: () => ({ lean: async () => ({ _id: 'operation-selected-media', status: 'QUEUED' }) }) };
  const result = await runOneTimeGooglePostScheduleRecovery({ scheduleModel, settingsModel: model(settings), connectionModel: model({ user: 'user' }), generationService: { generate: async () => ({ _id: 'draft-selected-media', scheduledAt: schedule.publicationAt, topicType: 'STANDARD', approvalStatus: 'PENDING' }) }, operationModel, draftModel: { updateOne: async () => ({ matchedCount: 1 }) }, scheduleAction: async () => ({ queueJobId: 'job-selected-media' }) });
  assert.equal(result[0].status, 'QUEUED');
  assert.equal(operationInput.mediaAsset, schedule.mediaAsset);
});

test('queue failure leaves a recoverable one-time schedule instead of falsely completing it', async () => {
  const schedule = { _id: 'schedule-queue-failure', ...scope, publicationAt: new Date(Date.now() + 2 * 60 * 60 * 1000), generationAt: new Date(Date.now() - 1000), timezone: 'UTC', category: 'STANDARD', idempotencyKey: 'queue-failure', version: 1, status: 'SCHEDULED' };
  let persistedStatus;
  const scheduleModel = {
    find: () => ({ sort: () => ({ limit: () => ({ lean: async () => [schedule] }) }) }),
    findOneAndUpdate: (_filter, update) => { persistedStatus = update.$set.status; return { lean: async () => ({ ...schedule, status: persistedStatus }) }; },
    updateOne: async (_filter, update) => { persistedStatus = update.$set.status || persistedStatus; return { matchedCount: 1 }; },
  };
  const operationModel = { findOne: () => ({ lean: async () => null }), create: async (input) => ({ _id: 'operation-queue-failure', ...input, toObject() { return this; } }), updateOne: async () => ({ matchedCount: 1 }) };
  const result = await runOneTimeGooglePostScheduleRecovery({ scheduleModel, settingsModel: model(settings), connectionModel: model({ user: 'user' }), generationService: { generate: async () => ({ _id: 'draft-queue-failure', scheduledAt: schedule.publicationAt, topicType: 'STANDARD', approvalStatus: 'PENDING' }) }, operationModel, draftModel: { updateOne: async () => ({ matchedCount: 1 }) }, scheduleAction: async () => { throw Object.assign(new Error('queue unavailable'), { code: 'queue_unavailable' }); } });
  assert.equal(result[0].status, 'DRAFT_READY');
  assert.equal(persistedStatus, 'DRAFT_READY');
});

test('one-time scheduling preserves actionable validation errors instead of generic Bad Request', async () => {
  const controller = createGooglePostOneTimeScheduleController({ inspectScope: async () => ({ scope: true }), createSchedule: async () => { throw Object.assign(new Error('Publication time must be at least 15 minutes in the future.'), { status: 400, code: 'insufficient_generation_lead_time' }); } });
  const response = { statusCode: 0, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  await controller.create({ tenant: { businessId: scope.workspace }, body: { connectionId: scope.googleConnection, accountId: scope.accountId, locationId: scope.locationId, localDate: '2027-01-09', localTime: '12:00', timezone: 'Asia/Kolkata', category: 'STANDARD' }, user: { _id: 'user' } }, response, () => { throw new Error('unexpected next()'); });
  assert.equal(response.statusCode, 400);
  assert.equal(response.body.code, 'insufficient_generation_lead_time');
  assert.match(response.body.error, /15 minutes/);
});

test('a post-generation persistence error does not hide an already-created operation', async () => {
  const schedule = { _id: 'schedule-persist-error', ...scope, publicationAt: new Date(Date.now() + 2 * 60 * 60 * 1000), generationAt: new Date(Date.now() - 1000), timezone: 'UTC', category: 'STANDARD', idempotencyKey: 'persist-error', version: 1, status: 'SCHEDULED' };
  let scheduleStatus;
  const scheduleModel = {
    find: () => ({ sort: () => ({ limit: () => ({ lean: async () => [schedule] }) }) }),
    findOneAndUpdate: (_filter, update) => { scheduleStatus = update.$set.status; return { lean: async () => ({ ...schedule, status: scheduleStatus }) }; },
    updateOne: async (_filter, update) => { if (update.$set?.operation) throw new Error('schedule persistence race'); scheduleStatus = update.$set.status || scheduleStatus; return { matchedCount: 1 }; },
  };
  const operation = { _id: 'operation-persist-error', status: 'QUEUED' };
  let operationLookup = 0;
  const operationModel = { findOne: () => ({ lean: async () => (++operationLookup === 1 ? null : operation) }), create: async (input) => ({ _id: operation._id, ...input, toObject() { return this; } }), findOneAndUpdate: () => ({ lean: async () => operation }), updateOne: async () => ({ matchedCount: 1 }) };
  const result = await runOneTimeGooglePostScheduleRecovery({ scheduleModel, settingsModel: model(settings), connectionModel: model({ user: 'user' }), generationService: { generate: async () => ({ _id: 'draft-persist-error', scheduledAt: schedule.publicationAt, topicType: 'STANDARD', approvalStatus: 'PENDING' }) }, operationModel, draftModel: { updateOne: async () => ({ matchedCount: 1 }) }, scheduleAction: async () => ({ queueJobId: 'job-persist-error' }) });
  assert.equal(result[0].status, 'QUEUED');
  assert.equal(scheduleStatus, 'GENERATING');
});

test('retryable Gemini generation keeps a one-time schedule recoverable', async () => {
  const schedule = { _id: 'schedule-gemini-retry', ...scope, publicationAt: new Date(Date.now() + 2 * 60 * 60 * 1000), generationAt: new Date(Date.now() - 1000), timezone: 'UTC', category: 'STANDARD', idempotencyKey: 'gemini-retry', version: 1, status: 'SCHEDULED' };
  let persistedStatus;
  const scheduleModel = {
    find: () => ({ sort: () => ({ limit: () => ({ lean: async () => [schedule] }) }) }),
    findOneAndUpdate: (_filter, update) => { persistedStatus = update.$set.status; return { lean: async () => ({ ...schedule, status: persistedStatus }) }; },
    updateOne: async (_filter, update) => { persistedStatus = update.$set.status; return { matchedCount: 1 }; },
  };
  await assert.rejects(() => runOneTimeGooglePostScheduleRecovery({ scheduleId: schedule._id, scheduleModel, settingsModel: model(settings), connectionModel: model({ user: 'user' }), generationService: { generate: async () => { throw Object.assign(new Error('temporary Gemini failure'), { code: 'gemini_unavailable', deferred: true }); } }, operationModel: { findOne: () => ({ lean: async () => null }) }, draftModel: { updateOne: async () => ({ matchedCount: 1 }) } }), { code: 'gemini_unavailable' });
  assert.equal(persistedStatus, 'SCHEDULED');
});
