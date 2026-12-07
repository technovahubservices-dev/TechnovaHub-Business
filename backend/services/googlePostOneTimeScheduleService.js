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

const keyFor = ({ workspace, googleConnection, accountId, locationId, publicationAt, category, instructions }) => createHash('sha256').update(JSON.stringify({ workspace: String(workspace), googleConnection: String(googleConnection), accountId: String(accountId), locationId: String(locationId), publicationAt: new Date(publicationAt).toISOString(), category, instructions: instructions || '' })).digest('hex');
const validAutomatic = (settings, now) => settings?.automaticPostsEnabled === true && settings.postMode === 'AUTOMATIC' && settings.consentStatus === 'GRANTED' && settings.consentVersion === 'v1' && settings.consentAcceptedAt && new Date(settings.consentAcceptedAt) <= now && !settings.consentRevokedAt;

export function parseOneTimePublicationAt({ scheduledAt, localDate, localTime, timezone }) {
  if (localDate || localTime) return localWallTimeToUtc(`${localDate}T${localTime}`, timezone);
  const value = new Date(scheduledAt);
  if (!Number.isFinite(value.getTime())) throw Object.assign(new Error('A valid future publication time is required.'), { code: 'invalid_schedule', status: 400 });
  return value;
}

export async function createOneTimeGooglePostSchedule({ workspace, googleConnection, accountId, locationId, publicationAt, timezone, category = 'STANDARD', instructions, createdBy, scheduleModel = GooglePostOneTimeSchedule, settingsModel = GooglePostAutomationSettings, connectionModel = GoogleConnection, linkModel = GoogleLocationLink, enqueueGeneration = enqueueGooglePostOneTimeGeneration, now = new Date() }) {
  if (publicationAt <= new Date(now.getTime() + 15 * 60 * 1000)) throw Object.assign(new Error('Publication time must be at least 15 minutes in the future.'), { code: 'insufficient_generation_lead_time', status: 400 });
  const settings = await settingsModel.findOne({ workspace, googleConnection, accountId, locationId }).lean();
  if (!validAutomatic(settings, now)) throw Object.assign(new Error('Automatic Publishing with valid consent is required.'), { code: 'automatic_consent_required', status: 409 });
  const connection = await connectionModel.findOne({ _id: googleConnection, credentials: { $exists: true }, reconnectRequired: { $ne: true }, disconnectPending: { $ne: true } }).select('_id user').lean();
  const link = await linkModel.findOne({ workspace, googleConnection, accountResource: `accounts/${accountId}`, locationResource: `accounts/${accountId}/locations/${locationId}`, status: 'linked' }).select('_id').lean();
  if (!connection || !link) throw Object.assign(new Error('The selected Google location is not linked.'), { code: 'location_not_linked', status: 403 });
  const generationAt = new Date(now);
  const idempotencyKey = keyFor({ workspace, googleConnection, accountId, locationId, publicationAt, category, instructions });
  const existing = await scheduleModel.findOne({ idempotencyKey }).lean();
  if (existing) return { schedule: existing, deduplicated: true };
  try {
    const schedule = await scheduleModel.create({ workspace, googleConnection, accountId, locationId, publicationAt, generationAt, timezone, category, instructions: instructions?.trim() || undefined, idempotencyKey, createdBy, status: 'SCHEDULED' });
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

export async function runOneTimeGooglePostScheduleRecovery({ scheduleId, expectedVersion, now = new Date(), limit = 50, scheduleModel = GooglePostOneTimeSchedule, settingsModel = GooglePostAutomationSettings, connectionModel = GoogleConnection, generationService, scheduleAction = createScheduledAction, operationModel = GooglePostPublicationOperation, draftModel = ContentDraft }) {
  const filter = scheduleId ? { _id: scheduleId, status: { $in: ['SCHEDULED', 'DRAFT_READY'] }, publicationAt: { $gt: now }, ...(expectedVersion ? { version: Number(expectedVersion) } : {}) } : { status: { $in: ['SCHEDULED', 'DRAFT_READY'] }, generationAt: { $lte: now }, publicationAt: { $gt: now } };
  const due = await scheduleModel.find(filter).sort({ generationAt: 1 }).limit(limit).lean();
  const results = [];
  for (const candidate of due) {
    const claimed = await scheduleModel.findOneAndUpdate({ _id: candidate._id, status: candidate.status, version: candidate.version }, { $set: { status: 'GENERATING' } }, { new: true }).lean();
    if (!claimed) continue;
    try {
      const settings = await settingsModel.findOne({ workspace: claimed.workspace, googleConnection: claimed.googleConnection, accountId: claimed.accountId, locationId: claimed.locationId }).lean();
      if (!validAutomatic(settings, now) || claimed.publicationAt <= now) throw Object.assign(new Error('Automatic publishing eligibility changed.'), { code: 'eligibility_changed' });
      const connection = await connectionModel.findOne({ _id: claimed.googleConnection }).select('user').lean();
      const draft = await generationService.generate({ workspace: claimed.workspace, googleConnection: claimed.googleConnection, accountId: claimed.accountId, locationId: claimed.locationId, type: claimed.category, category: claimed.category, instructions: claimed.instructions, scheduledAt: claimed.publicationAt, timezone: claimed.timezone, userId: connection.user, slotKey: `one-time:${claimed.idempotencyKey}` });
      await draftModel.updateOne({ _id: draft._id, workspace: claimed.workspace }, { $set: { approvalStatus: 'APPROVED' } });
      const queued = await scheduleGeneratedDraft({ draft: { ...draft, approvalStatus: 'APPROVED' }, settings: { ...settings, googleConnection: claimed.googleConnection, accountId: claimed.accountId, locationId: claimed.locationId }, workspace: claimed.workspace, userId: connection.user, oneTimeSchedule: claimed._id, operationModel, scheduleAction, draftModel });
      await scheduleModel.updateOne({ _id: claimed._id, status: 'GENERATING', version: claimed.version }, { $set: { status: queued.queued ? 'QUEUED' : 'DRAFT_READY', draft: draft._id, operation: queued.operation?._id } });
      results.push({ id: claimed._id, status: queued.queued ? 'QUEUED' : 'DRAFT_READY' });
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
      const retryableGeneration = Boolean(error?.deferred) || ['gemini_unavailable', 'gemini_timeout', 'gemini_rate_limited', 'gemini_busy'].includes(reasonCode);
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
