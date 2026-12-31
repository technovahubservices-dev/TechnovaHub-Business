import { createHash } from 'node:crypto';
import GooglePostOneTimeSchedule from '../models/GooglePostOneTimeSchedule.js';
import GooglePostAutomationSettings from '../models/GooglePostAutomationSettings.js';
import GoogleConnection from '../models/GoogleConnection.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import ContentDraft from '../models/ContentDraft.js';
import GooglePostPublicationOperation from '../models/GooglePostPublicationOperation.js';
import { scheduleGeneratedDraft } from './googlePostGenerationScheduler.js';
import { localWallTimeToUtc } from './postTimezone.js';
import { createScheduledAction } from './scheduledActionService.js';
import { enqueueGooglePostOneTimeGeneration } from './jobQueue.js';
import GoogleDriveMedia from '../models/GoogleDriveMedia.js';
import mongoose from 'mongoose';

const keyFor = ({ workspace, googleConnection, accountId, locationId, publicationAt, category, instructions, mediaId }) => createHash('sha256').update(JSON.stringify({ workspace: String(workspace), googleConnection: String(googleConnection), accountId: String(accountId), locationId: String(locationId), publicationAt: new Date(publicationAt).toISOString(), category, instructions: instructions || '', mediaId: mediaId ? String(mediaId) : '' })).digest('hex');
const weeklyAutomationTestKey = ({ workspace, googleConnection, accountId, locationId, draftId }) => `weekly-automation-test:v1:${createHash('sha256').update(`${workspace}:${googleConnection}:${accountId}:${locationId}:${draftId}`).digest('hex')}`;
const isWeeklyAutomationTestSchedule = (schedule) => String(schedule?.idempotencyKey || '').startsWith('weekly-automation-test:v1:');
const validAutomatic = (settings, now) => settings?.automaticPostsEnabled === true && settings.postMode === 'AUTOMATIC' && settings.consentStatus === 'GRANTED' && settings.consentVersion === 'v1' && settings.consentAcceptedAt && new Date(settings.consentAcceptedAt) <= now && !settings.consentRevokedAt;

export function parseOneTimePublicationAt({ scheduledAt, localDate, localTime, timezone }) {
  if (localDate || localTime) return localWallTimeToUtc(`${localDate}T${localTime}`, timezone);
  const value = new Date(scheduledAt);
  if (!Number.isFinite(value.getTime())) throw Object.assign(new Error('A valid future publication time is required.'), { code: 'invalid_schedule', status: 400 });
  return value;
}

export async function createOneTimeGooglePostSchedule({ workspace, googleConnection, accountId, locationId, publicationAt, timezone, category = 'STANDARD', instructions, mediaId, createdBy, scheduleModel = GooglePostOneTimeSchedule, settingsModel = GooglePostAutomationSettings, connectionModel = GoogleConnection, linkModel = GoogleLocationLink, mediaModel = GoogleDriveMedia, enqueueGeneration = enqueueGooglePostOneTimeGeneration, now = new Date() }) {
  if (publicationAt <= new Date(now.getTime() + 15 * 60 * 1000)) throw Object.assign(new Error('Publication time must be at least 15 minutes in the future.'), { code: 'insufficient_generation_lead_time', status: 400 });
  const settings = await settingsModel.findOne({ workspace, googleConnection, accountId, locationId }).lean();
  if (!validAutomatic(settings, now)) throw Object.assign(new Error('Automatic Publishing with valid consent is required.'), { code: 'automatic_consent_required', status: 409 });
  const connection = await connectionModel.findOne({ _id: googleConnection, credentials: { $exists: true }, reconnectRequired: { $ne: true }, disconnectPending: { $ne: true } }).select('_id user').lean();
  const link = await linkModel.findOne({ workspace, googleConnection, accountResource: `accounts/${accountId}`, locationResource: `accounts/${accountId}/locations/${locationId}`, status: 'linked' }).select('_id').lean();
  if (!connection || !link) throw Object.assign(new Error('The selected Google location is not linked.'), { code: 'location_not_linked', status: 403 });
  const selectedMediaId = mediaId ? String(mediaId).trim() : '';
  if (selectedMediaId) {
    if (!mongoose.isObjectIdOrHexString(selectedMediaId)) throw Object.assign(new Error('A valid media ID is required.'), { code: 'invalid_media_id', status: 400 });
    const selected = await mediaModel.findOne({ _id: selectedMediaId, workspace, status: 'AVAILABLE' }).select('_id').lean();
    if (!selected) throw Object.assign(new Error('The selected image is no longer available.'), { code: 'media_not_available', status: 409 });
  }
  const generationAt = new Date(now);
  const idempotencyKey = keyFor({ workspace, googleConnection, accountId, locationId, publicationAt, category, instructions, mediaId: selectedMediaId });
  const existing = await scheduleModel.findOne({ idempotencyKey }).lean();
  if (existing) return { schedule: existing, deduplicated: true };
  try {
    const schedule = await scheduleModel.create({ workspace, googleConnection, accountId, locationId, publicationAt, generationAt, timezone, category, instructions: instructions?.trim() || undefined, ...(selectedMediaId ? { mediaAsset: selectedMediaId } : {}), idempotencyKey, createdBy, status: 'SCHEDULED' });
    try {
      const generationJob = await enqueueGeneration({ scheduleId: schedule._id, workspace, version: schedule.version ?? 1 });
      if (generationJob?.id && typeof scheduleModel.updateOne === 'function') await scheduleModel.updateOne({ _id: schedule._id, status: 'SCHEDULED', version: schedule.version }, { $set: { generationJobId: generationJob.id } });
    } catch (error) {
      if (typeof scheduleModel.updateOne === 'function') await scheduleModel.updateOne({ _id: schedule._id, status: 'SCHEDULED', version: schedule.version }, { $set: { errorReason: 'generation_enqueue_failed' } }).catch(() => {});
    }
    return { schedule, deduplicated: false };
  } catch (error) {
    if (error?.code === 11000) return { schedule: await scheduleModel.findOne({ idempotencyKey }).lean(), deduplicated: true };
    throw error;
  }
}

export async function createWeeklyAutomationTestPublicationSchedule({ workspace, googleConnection, accountId, locationId, draft, publicationAt, timezone, createdBy, scheduleModel = GooglePostOneTimeSchedule } = {}) {
  if (!workspace || !googleConnection || !accountId || !locationId || !draft?._id) throw Object.assign(new Error('Weekly automation test publication identity is incomplete.'), { code: 'weekly_test_schedule_identity_invalid', status: 400 });
  const idempotencyKey = weeklyAutomationTestKey({ workspace, googleConnection, accountId, locationId, draftId: draft._id });
  const existing = await scheduleModel.findOne({ idempotencyKey }).lean();
  if (existing) return { schedule: existing, deduplicated: true };
  try {
    const schedule = await scheduleModel.create({ workspace, googleConnection, accountId, locationId, publicationAt: new Date(publicationAt), generationAt: new Date(), timezone, category: draft.topicType === 'EVENT' ? 'EVENT' : draft.topicType === 'OFFER' ? 'OFFER' : 'STANDARD', mediaAsset: draft.mediaAsset, status: 'DRAFT_READY', draft: draft._id, idempotencyKey, createdBy });
    return { schedule, deduplicated: false };
  } catch (error) {
    if (error?.code === 11000) return { schedule: await scheduleModel.findOne({ idempotencyKey }).lean(), deduplicated: true };
    throw error;
  }
}

export async function runOneTimeGooglePostScheduleRecovery({ scheduleId, expectedVersion, now = new Date(), limit = 50, scheduleModel = GooglePostOneTimeSchedule, settingsModel = GooglePostAutomationSettings, connectionModel = GoogleConnection, generationService, scheduleAction = createScheduledAction, operationModel = GooglePostPublicationOperation, draftModel = ContentDraft, mediaModel = GoogleDriveMedia, crossPublisher = null, mediaService = null }) {
  const filter = scheduleId
    ? { _id: scheduleId, status: { $in: ['SCHEDULED', 'DRAFT_READY'] }, $or: [{ publicationAt: { $gt: now } }, { idempotencyKey: { $regex: '^weekly-automation-test:v1:' } }], ...(expectedVersion ? { version: Number(expectedVersion) } : {}) }
    : { status: { $in: ['SCHEDULED', 'DRAFT_READY'] }, generationAt: { $lte: now }, $or: [{ publicationAt: { $gt: now } }, { idempotencyKey: { $regex: '^weekly-automation-test:v1:' } }] };
  const due = await scheduleModel.find(filter).sort({ generationAt: 1 }).limit(limit).lean();
  const results = [];
  for (const candidate of due) {
    const claimed = await scheduleModel.findOneAndUpdate({ _id: candidate._id, status: candidate.status, version: candidate.version }, { $set: { status: 'GENERATING' } }, { new: true }).lean();
    if (!claimed) continue;
    try {
      const settings = await settingsModel.findOne({ workspace: claimed.workspace, googleConnection: claimed.googleConnection, accountId: claimed.accountId, locationId: claimed.locationId }).lean();
      const weeklyAutomationTest = isWeeklyAutomationTestSchedule(claimed);
      if (!validAutomatic(settings, now) || (!weeklyAutomationTest && claimed.publicationAt <= now)) throw Object.assign(new Error('Automatic publishing eligibility changed.'), { code: 'eligibility_changed' });
      const connection = await connectionModel.findOne({ _id: claimed.googleConnection }).select('user').lean();
      const persistedTestDraft = isWeeklyAutomationTestSchedule(claimed) && claimed.draft
        ? await draftModel.findOne({ _id: claimed.draft, workspace: claimed.workspace, googleConnection: claimed.googleConnection, accountId: claimed.accountId, locationId: claimed.locationId }).lean()
        : null;
      const draft = persistedTestDraft || await generationService.generate({ workspace: claimed.workspace, googleConnection: claimed.googleConnection, accountId: claimed.accountId, locationId: claimed.locationId, type: claimed.category, category: claimed.category, instructions: claimed.instructions, scheduledAt: claimed.publicationAt, timezone: claimed.timezone, userId: connection.user, slotKey: `one-time:${claimed.idempotencyKey}`, generateImage: !claimed.mediaAsset });
      if (draft.status === 'REJECTED' || draft.approvalStatus === 'REJECTED') {
        await scheduleModel.updateOne({ _id: claimed._id, status: 'GENERATING', version: claimed.version }, { $set: { status: 'FAILED', draft: draft._id, errorReason: 'draft_rejected' } });
        results.push({ id: claimed._id, status: 'FAILED', reasonCode: 'draft_rejected' });
        continue;
      }
      if (draft.mediaAsset && (weeklyAutomationTest || !claimed.mediaAsset)) {
        const mediaQuery = mediaModel.findOne({ _id: draft.mediaAsset, workspace: claimed.workspace });
        const media = typeof mediaQuery?.select === 'function' ? await mediaQuery.select('status').lean() : await mediaQuery;
        if (media?.status !== 'AVAILABLE') {
          if (weeklyAutomationTest && media?.status === 'PENDING_REVIEW') {
            const promoted = await mediaModel.updateOne(
              { _id: draft.mediaAsset, workspace: claimed.workspace, googleConnection: claimed.googleConnection, status: 'PENDING_REVIEW', source: 'AI_GENERATED' },
              { $set: { status: 'AVAILABLE', reviewedBy: claimed.createdBy, reviewedAt: now } },
            );
            if (promoted?.modifiedCount === 1 || promoted?.matchedCount === 1) {
              // Continue through the normal publication validation with the
              // same generated asset; no provider or format checks are skipped.
            } else {
              await scheduleModel.updateOne({ _id: claimed._id, status: 'GENERATING', version: claimed.version }, { $set: { status: 'DRAFT_READY', draft: draft._id, errorReason: 'media_pending_review' } });
              results.push({ id: claimed._id, status: 'DRAFT_READY', reasonCode: 'media_pending_review' });
              continue;
            }
          } else {
            const status = media?.status === 'REJECTED' ? 'FAILED' : 'DRAFT_READY';
            const reasonCode = media?.status === 'REJECTED' ? 'media_rejected' : 'media_pending_review';
            await scheduleModel.updateOne({ _id: claimed._id, status: 'GENERATING', version: claimed.version }, { $set: { status, draft: draft._id, errorReason: reasonCode } });
            results.push({ id: claimed._id, status, reasonCode });
            continue;
          }
        }
      }
      if (weeklyAutomationTest) {
        await draftModel.updateOne(
          { _id: draft._id, workspace: claimed.workspace, googleConnection: claimed.googleConnection, accountId: claimed.accountId, locationId: claimed.locationId, approvalStatus: { $ne: 'REJECTED' } },
          { $set: { approvalStatus: 'APPROVED' } },
        );
      }
      if (!weeklyAutomationTest) await draftModel.updateOne({ _id: draft._id, workspace: claimed.workspace }, { $set: { approvalStatus: 'APPROVED' } });
      const queued = await scheduleGeneratedDraft({ draft: { ...draft, approvalStatus: 'APPROVED' }, settings: { ...settings, googleConnection: claimed.googleConnection, accountId: claimed.accountId, locationId: claimed.locationId }, workspace: claimed.workspace, userId: connection.user, oneTimeSchedule: claimed._id, mediaAsset: claimed.mediaAsset || draft.mediaAsset, operationModel, scheduleAction, draftModel, mediaModel, crossPublisher, mediaService });
      if (queued.reasonCode === 'media_pending_review') {
        await draftModel.updateOne({ _id: draft._id, workspace: claimed.workspace }, { $set: { approvalStatus: 'PENDING' } });
      }
      await scheduleModel.updateOne({ _id: claimed._id, status: 'GENERATING', version: claimed.version }, { $set: { status: queued.queued ? 'QUEUED' : 'DRAFT_READY', draft: draft._id, operation: queued.operation?._id } });
      results.push({ id: claimed._id, status: queued.queued ? 'QUEUED' : 'DRAFT_READY', publicationResults: { google: { status: queued.queued ? 'QUEUED' : 'DRAFT_READY', operationId: queued.operation?._id ? String(queued.operation._id) : null }, instagram: queued.instagramPublication ? { status: queued.instagramPublication.status, publicationId: String(queued.instagramPublication.id) } : { status: queued.instagramReason ? 'FAILED_TO_SCHEDULE' : 'NOT_REQUESTED', reasonCode: queued.instagramReason || null } } });
    } catch (error) {
      const persistedOperation = typeof operationModel.findOne === 'function'
        ? await operationModel.findOne({ workspace: claimed.workspace, oneTimeSchedule: claimed._id }).lean().catch(() => null)
        : null;
      const persistedDraft = typeof draftModel.findOne === 'function'
        ? await draftModel.findOne({ _id: { $exists: true }, workspace: claimed.workspace, googleConnection: claimed.googleConnection, accountId: claimed.accountId, locationId: claimed.locationId, generationSlotKey: `one-time:${claimed.idempotencyKey}` }).lean().catch(() => null)
        : null;
      const recoveredStatus = persistedOperation?.status === 'QUEUED'
        ? 'QUEUED'
        : persistedOperation?.status === 'SCHEDULED'
          ? 'DRAFT_READY'
        : persistedDraft
          ? 'DRAFT_READY'
          : 'FAILED';
      const reasonCode = error?.code || 'generation_failed';
      const retryableGeneration = Boolean(error?.deferred) || ['gemini_unavailable', 'gemini_timeout', 'gemini_rate_limited', 'gemini_busy', 'openai_image_unavailable', 'openai_image_timeout', 'openai_image_rate_limited'].includes(reasonCode);
      console.error('Google Post one-time generation failed', {
        workspace: String(claimed.workspace),
        connection: String(claimed.googleConnection),
        location: String(claimed.locationId),
        scheduleId: String(claimed._id),
        stage: persistedOperation ? 'schedule_state_recovery' : 'generation_or_queue',
        errorName: error?.name || 'Error',
        code: reasonCode,
        providerStatus: error?.diagnostics?.httpStatus,
        providerCode: error?.diagnostics?.providerCode,
        stackLocation: String(error?.stack || '').split('\n')[1]?.trim()?.slice(0, 240),
      });
      const retryStatus = retryableGeneration && !persistedOperation && !persistedDraft ? 'SCHEDULED' : recoveredStatus;
      await scheduleModel.updateOne({ _id: claimed._id, status: 'GENERATING', version: claimed.version }, { $set: { status: retryStatus, errorReason: retryStatus === 'FAILED' ? reasonCode : reasonCode, ...(persistedDraft?._id ? { draft: persistedDraft._id } : {}), ...(persistedOperation?._id ? { operation: persistedOperation._id } : {}) } }).catch(() => {});
      if (retryableGeneration && scheduleId) throw error;
      results.push({ id: claimed._id, status: retryStatus, reasonCode });
    }
  }
  return results;
}

export function startOneTimeGooglePostScheduleScheduler({ intervalMs = 60_000, run = runOneTimeGooglePostScheduleRecovery, logger = console } = {}) {
  let running = false;
  const tick = async () => { if (running) return; running = true; try { await run(); } catch (error) { logger.warn?.('Google Post one-time schedule recovery failed', { errorName: error?.name, code: error?.code || 'one_time_recovery_failed' }); } finally { running = false; } };
  const timer = setInterval(tick, intervalMs); timer.unref?.(); void tick();
  return { runNow: tick, stop: () => clearInterval(timer) };
}
