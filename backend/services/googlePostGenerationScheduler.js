import GooglePostAutomationSettings from '../models/GooglePostAutomationSettings.js';
import GoogleConnection from '../models/GoogleConnection.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import { createGooglePostGenerationService, generationSlotKey, weeklyGenerationSlots } from './googlePostGenerationService.js';
import { acquireRecoveryLock, releaseRecoveryLock } from './googlePostRecoveryService.js';
import GooglePostPublicationOperation from '../models/GooglePostPublicationOperation.js';
import { createHash } from 'node:crypto';
import { createScheduledAction } from './scheduledActionService.js';
import ContentDraft from '../models/ContentDraft.js';
import GoogleDriveMedia from '../models/GoogleDriveMedia.js';
import { developmentWeeklyPublicationTime, developmentWeeklySlotCutoff } from '../config/development.js';

export const GOOGLE_POST_SCHEDULER_DEFAULT_INTERVAL_MS = 60_000;
export const GOOGLE_POST_SCHEDULER_MIN_INTERVAL_MS = 30_000;

export function normalizeGooglePostSchedulerIntervalMs(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return GOOGLE_POST_SCHEDULER_DEFAULT_INTERVAL_MS;
  return Math.max(GOOGLE_POST_SCHEDULER_MIN_INTERVAL_MS, Math.floor(parsed));
}

export function googlePostSchedulerIntervalMs(env = process.env) {
  const configured = env?.GOOGLE_POST_SCHEDULER_INTERVAL_MS;
  return configured === undefined || configured === ''
    ? GOOGLE_POST_SCHEDULER_DEFAULT_INTERVAL_MS
    : normalizeGooglePostSchedulerIntervalMs(configured);
}

const operationKey = ({ workspace, googleConnection, accountId, locationId, scheduledAt, topicType }) => createHash('sha256')
  .update(`${workspace}:${googleConnection}:${accountId}:${locationId}:${new Date(scheduledAt).toISOString()}:${topicType}`)
  .digest('hex');

export async function inspectGenerationConnection({ connectionModel, connectionId }) {
  const query = connectionModel.findOne({ _id: connectionId, credentials: { $exists: true }, reconnectRequired: { $ne: true }, disconnectPending: { $ne: true } });
  const connection = await query.select('_id user workspace reconnectRequired disconnectPending').lean();
  if (connection) return { connection, reasonCode: null };
  // A failed eligibility query must be diagnosable without exposing credentials.
  // This second lookup is read-only and distinguishes a missing connection from
  // a connection that needs reauthorization or is disconnecting.
  const diagnostic = await connectionModel.findOne({ _id: connectionId }).select('_id user workspace reconnectRequired disconnectPending +credentials').lean();
  if (!diagnostic) return { connection: null, reasonCode: 'connection_not_found' };
  if (diagnostic.disconnectPending) return { connection: null, reasonCode: 'disconnect_pending' };
  if (diagnostic.reconnectRequired || diagnostic.credentials === undefined || diagnostic.credentials === null) return { connection: null, reasonCode: diagnostic.reconnectRequired ? 'reauthorization_required' : 'credentials_missing' };
  return { connection: null, reasonCode: 'connection_unavailable' };
}

export function calculateGooglePostScheduleStatus(settings, now = new Date(), leadTimeMs = undefined, earliestQueuedPublicationAt = null) {
  try {
    const slots = weeklyGenerationSlots(settings, now, leadTimeMs, { dueOnly: false });
    const next = slots.find((slot) => slot.generationAt > now);
    return {
      nextConfiguredGenerationAt: next?.generationAt ?? null,
      nextConfiguredPublicationAt: next?.scheduledAt ?? null,
      earliestQueuedPublicationAt: earliestQueuedPublicationAt ?? null,
      // Legacy aliases retained for existing clients. nextPublicationAt has
      // historically represented the earliest queued operation.
      nextGenerationAt: next?.generationAt ?? null,
      nextPublicationAt: earliestQueuedPublicationAt ?? null,
    };
  } catch {
    return {
      nextConfiguredGenerationAt: null,
      nextConfiguredPublicationAt: null,
      earliestQueuedPublicationAt: earliestQueuedPublicationAt ?? null,
      nextGenerationAt: null,
      nextPublicationAt: earliestQueuedPublicationAt ?? null,
    };
  }
}

export async function scheduleGeneratedDraft({ draft, settings, workspace, userId, oneTimeSchedule, mediaAsset, now = new Date(), operationModel = GooglePostPublicationOperation, scheduleAction = createScheduledAction, draftModel = ContentDraft, mediaModel = GoogleDriveMedia, crossPublisher = null, mediaService = null }) {
  if (settings?.publishToGoogle === false) return { operation: null, created: false, queued: false, googleDisabled: true, reasonCode: 'google_publishing_disabled' };
  const scope = { workspace, googleConnection: settings.googleConnection, accountId: settings.accountId, locationId: settings.locationId };
  // A development poll can land just after a one-minute test slot. Keep the
  // same generated draft and publication pipeline, but hand BullMQ a near-
  // immediate future timestamp so the real scheduled-action worker can run it.
  const publicationAt = oneTimeSchedule ? new Date(draft.scheduledAt) : developmentWeeklyPublicationTime(draft.scheduledAt, now);
  const existing = await operationModel.findOne({ workspace, draft: draft._id }).lean();
  if (existing) return { operation: existing, created: false, deduplicated: true };
  const selectedMediaAsset = mediaAsset || draft.mediaAsset;
  if (selectedMediaAsset && !mediaAsset && typeof mediaModel?.findOne === 'function') {
    const mediaQuery = mediaModel.findOne({ _id: selectedMediaAsset, workspace });
    const media = typeof mediaQuery?.select === 'function'
      ? await mediaQuery.select('status').lean()
      : await mediaQuery;
    if (media?.status !== 'AVAILABLE') return { created: false, queued: false, pendingReview: media?.status === 'PENDING_REVIEW', reasonCode: media?.status === 'PENDING_REVIEW' ? 'media_pending_review' : media?.status === 'REJECTED' ? 'media_rejected' : 'media_not_available' };
  }
  let operation;
  try {
    operation = await operationModel.create({
      ...scope,
      draft: draft._id,
      ...(oneTimeSchedule ? { oneTimeSchedule } : {}),
      ...(selectedMediaAsset ? { mediaAsset: selectedMediaAsset } : {}),
      idempotencyKey: operationKey({ ...scope, scheduledAt: publicationAt, topicType: draft.topicType }),
      scheduledAt: publicationAt,
      status: 'SCHEDULED',
      version: 1,
    });
  } catch (error) {
    if (error?.code !== 11000) throw error;
    const duplicate = await operationModel.findOne({ workspace, draft: draft._id }).lean();
    if (duplicate) return { operation: duplicate, created: false, deduplicated: true };
    throw error;
  }
  let instagramPublication;
  let instagramReason;
  if (settings?.publishToInstagram === true && crossPublisher?.prepare && mediaService?.reserve && mediaService?.publishSource && selectedMediaAsset && settings.instagramConnection) {
    try {
      const mediaQuery = mediaModel.findOne({ _id: selectedMediaAsset, workspace, status: 'AVAILABLE' });
      const media = typeof mediaQuery?.select === 'function' ? await mediaQuery.select('status mimeType').lean() : await mediaQuery;
      if (media?.mimeType !== 'image/jpeg') instagramReason = media ? 'instagram_requires_jpeg' : 'instagram_media_not_available';
      else {
        const reserved = await mediaService.reserve({ workspaceId: workspace, publicationId: operation._id, mediaId: selectedMediaAsset });
        if (!reserved) instagramReason = 'instagram_media_reservation_failed';
        else {
          try {
            const prepared = await crossPublisher.prepare({ workspaceId: workspace, userId, instagramConnectionId: settings.instagramConnection, googleConnectionId: settings.googleConnection, mediaAssetId: reserved._id, caption: draft.content, scheduledAt: publicationAt, draftId: draft._id, mediaUrl: mediaService.publishSource(reserved), googlePostOperationId: operation._id });
            instagramPublication = prepared.publication;
            await operationModel.updateOne({ _id: operation._id, workspace, status: 'SCHEDULED' }, { $set: { instagramPublication: prepared.publication.id } });
          } catch (error) {
            instagramReason = error?.code || 'instagram_cross_publish_failed';
            await mediaService.release({ workspaceId: workspace, publicationId: operation._id }).catch(() => {});
          }
        }
      }
    } catch (error) {
      instagramReason = error?.code || 'instagram_cross_publish_failed';
      await mediaService.release({ workspaceId: workspace, publicationId: operation._id }).catch(() => {});
    }
  } else if (settings?.publishToInstagram === true) {
    instagramReason = !settings.instagramConnection ? 'instagram_connection_required' : 'instagram_cross_publish_unavailable';
  }
  try {
    const action = await scheduleAction({
      workspace,
      createdBy: userId,
      actionType: 'GOOGLE_POST_PUBLICATION',
      resourceType: 'GooglePostPublicationOperation',
      resourceId: String(operation._id),
      operationVersion: operation.version,
      scheduledAt: operation.scheduledAt,
      timezone: settings.timezone,
    });
    const queued = await operationModel.findOneAndUpdate(
      { _id: operation._id, version: operation.version, status: 'SCHEDULED' },
      { $set: { status: 'QUEUED', queueJobId: action.queueJobId, errorReason: null } },
      { new: true },
    ).lean();
    await draftModel.updateOne(
      { _id: draft._id, workspace, status: 'DRAFT' },
      { $set: { status: 'SCHEDULED' } },
    );
    return { operation: queued ?? operation, created: true, queued: true, ...(instagramPublication ? { instagramPublication } : {}), ...(instagramReason ? { instagramReason } : {}) };
  } catch (error) {
    // MongoDB and BullMQ are not transactional. Keep the operation recoverable;
    // the recovery scheduler can reconstruct the current-version job later.
    await operationModel.updateOne(
      { _id: operation._id, version: operation.version, status: 'SCHEDULED' },
      { $set: { queueJobId: null, errorReason: 'queue_enqueue_failed' } },
    ).catch(() => {});
    return { operation: { ...operation.toObject(), errorReason: 'queue_enqueue_failed' }, created: true, queued: false, ...(instagramPublication ? { instagramPublication } : {}), ...(instagramReason ? { instagramReason } : {}), reasonCode: error?.code ?? 'queue_enqueue_failed' };
  }
}

export async function runWeeklyGooglePostGeneration({ gemini, redis, logger = console, limit = 50, now = new Date(), generationLeadTimeMs = undefined, intervalMs = googlePostSchedulerIntervalMs(), settingsModel = GooglePostAutomationSettings, connectionModel = GoogleConnection, linkModel = GoogleLocationLink, operationModel = GooglePostPublicationOperation, draftModel = ContentDraft, mediaModel = GoogleDriveMedia, generationService, scheduleAction = createScheduledAction, crossPublisher = null, mediaService = null, workspaceId = null, forceRun = false, testRunId = null }) {
  const schedulerIntervalMs = normalizeGooglePostSchedulerIntervalMs(intervalMs);
  const pageSize = Math.min(100, Math.max(1, Number(limit) || 50));
  logger.info?.('Google Post weekly generation started', { settingsPageSize: pageSize });
  const service = generationService ?? createGooglePostGenerationService({ gemini });
  const results = [];
  let afterId;
  while (true) {
    const filter = { postMode: { $in: ['AUTOMATIC', 'SUGGESTIONS_ONLY'] }, ...(workspaceId ? { workspace: workspaceId } : {}), ...(afterId ? { _id: { $gt: afterId } } : {}) };
    const settingsRows = await settingsModel.find(filter).sort({ _id: 1 }).limit(pageSize).lean();
    if (!settingsRows.length) break;
  for (const settings of settingsRows) {
    const workspace = String(settings.workspace || '');
    const targetFilter = { workspace: settings.workspace, googleConnection: settings.googleConnection, accountId: settings.accountId, locationId: settings.locationId };
    const runAt = new Date(now);
    const writeStatus = async (status) => {
      if (typeof settingsModel.updateOne !== 'function') return;
      try {
        await settingsModel.updateOne(targetFilter, { $set: { generationStatus: { ...status, lastRunAt: runAt, nextExpectedRunAt: new Date(runAt.getTime() + schedulerIntervalMs), updatedAt: new Date() } } });
      } catch (error) {
        logger.warn?.('Google Post generation status persistence failed', {
          workspace,
          connection: settings.googleConnection ? String(settings.googleConnection) : undefined,
          accountId: settings.accountId ? String(settings.accountId) : undefined,
          locationId: settings.locationId ? String(settings.locationId) : undefined,
          attemptedStatus: status.lastResult ?? undefined,
          reasonCode: 'status_persist_failed',
          errorName: error?.name,
          code: error?.code ?? 'status_persist_failed',
          errorMessage: String(error?.message ?? 'status persistence failed').slice(0, 200),
        });
      }
    };
    if (!workspace || !settings.googleConnection || !settings.accountId || !settings.locationId) { logger.info?.('Google Post weekly generation skipped', { workspace: workspace || undefined, reasonCode: 'target_incomplete' }); continue; }
    const consentAcceptedAt = settings.consentAcceptedAt ? new Date(settings.consentAcceptedAt) : null;
    const validConsent = settings.consentStatus === 'GRANTED'
      && settings.consentVersion === 'v1'
      && consentAcceptedAt
      && Number.isFinite(consentAcceptedAt.getTime())
      && consentAcceptedAt <= runAt
      && !settings.consentRevokedAt;
    if (settings.postMode === 'AUTOMATIC' && !(settings.automaticPostsEnabled && validConsent)) {
      logger.info?.('Google Post weekly generation skipped', { workspace, reasonCode: 'automatic_consent_or_mode_invalid', mode: settings.postMode });
      await writeStatus({ lastResult: 'SKIPPED', lastError: 'automatic_consent_or_mode_invalid' });
      continue;
    }
    // workspace is optional on legacy OAuth records. The linked-location row is
    // the authoritative workspace-scoped association; requiring the optional
    // connection.workspace field here would silently skip valid legacy targets.
    let connection;
    let link;
    try {
      const inspected = await inspectGenerationConnection({ connectionModel, connectionId: settings.googleConnection });
      connection = inspected.connection;
      if (!connection) {
        logger.info?.('Google Post weekly generation connection unavailable', { workspace, connection: String(settings.googleConnection), accountId: String(settings.accountId), locationId: String(settings.locationId), reasonCode: inspected.reasonCode });
        await writeStatus({ lastResult: 'SKIPPED', lastError: inspected.reasonCode });
        results.push({ workspace, generated: 0, status: 'SKIPPED', reasonCode: inspected.reasonCode });
        continue;
      }
      link = await linkModel.findOne({ workspace: settings.workspace, googleConnection: settings.googleConnection, accountResource: `accounts/${settings.accountId}`, locationResource: `accounts/${settings.accountId}/locations/${settings.locationId}`, status: 'linked' }).select('_id').lean();
    } catch (error) {
      logger.warn?.('Google Post weekly generation target validation failed', { workspace, reasonCode: 'target_validation_failed', errorName: error?.name, code: error?.code ?? 'target_validation_failed' });
      await writeStatus({ lastResult: 'FAILED', lastError: 'target_validation_failed' });
      results.push({ workspace, generated: 0, status: 'FAILED', reasonCode: 'target_validation_failed' });
      continue;
    }
    if (!link) { logger.info?.('Google Post weekly generation skipped', { workspace, reasonCode: 'location_not_linked' }); await writeStatus({ lastResult: 'SKIPPED', lastError: 'location_not_linked' }); continue; }
    const token = `${process.pid}:${workspace}:generation`;
    const lockKey = `technovahub:google-post-generation:${workspace}`;
    if (!await acquireRecoveryLock(redis, lockKey, token, 10 * 60 * 1000)) continue;
    let dueSlotCount = 0;
    try {
      logger.info?.('Google Post generation stage started', { workspace, mode: settings.postMode, scheduledTimezone: settings.timezone });
      const dueSlots = weeklyGenerationSlots(settings, runAt, generationLeadTimeMs);
      const forcedSlot = forceRun && !dueSlots.length
        ? weeklyGenerationSlots(settings, runAt, generationLeadTimeMs, { dueOnly: false }).find((slot) => slot.generationAt > runAt)
        : null;
      const effectiveSlots = forcedSlot ? [forcedSlot] : dueSlots;
      dueSlotCount = effectiveSlots.length;
      logger.info?.('Google Post generation slots evaluated', {
        workspace,
        now: runAt.toISOString(),
        timezone: settings.timezone,
        configuredDays: settings.preferredPostingDays,
        configuredTimes: settings.preferredPostingTimes,
        dueSlotCount: effectiveSlots.length,
        nextDueScheduledAt: effectiveSlots[0]?.scheduledAt?.toISOString(),
        nextDueGenerationAt: effectiveSlots[0]?.generationAt?.toISOString(),
      });
      const generatedDrafts = await service.weekly({ workspace: settings.workspace, googleConnection: settings.googleConnection, accountId: settings.accountId, locationId: settings.locationId, settings, userId: connection.user, now: runAt, leadTimeMs: generationLeadTimeMs, forcedSlot, testRunId });
      const skippedSlots = Array.isArray(generatedDrafts.skippedSlots) ? generatedDrafts.skippedSlots : [];
      // Keep one draft per persisted slot even if a provider or recovered run
      // returns the same slot more than once in a single batch.
      const seenSlots = new Set();
      const drafts = generatedDrafts.filter((draft) => {
        const slot = draft.scheduledAt ? `${new Date(draft.scheduledAt).toISOString()}:${draft.topicType || 'STANDARD'}` : String(draft._id);
        if (seenSlots.has(slot)) return false;
        seenSlots.add(slot);
        return true;
      });
      const scheduled = [];
      if (settings.postMode === 'AUTOMATIC') {
        const weeklySlotKeys = new Set(effectiveSlots.map((slot) => generationSlotKey({
          workspace: settings.workspace,
          googleConnection: settings.googleConnection,
          accountId: settings.accountId,
          locationId: settings.locationId,
          scheduledAt: slot.scheduledAt,
          topicType: 'STANDARD',
        })));
        const existingDrafts = weeklySlotKeys.size
          ? await draftModel.find({
            workspace: settings.workspace,
            googleConnection: settings.googleConnection,
            accountId: settings.accountId,
            locationId: settings.locationId,
            generationSlotKey: { $in: [...weeklySlotKeys] },
            aiGenerated: true,
            status: { $in: ['DRAFT', 'SCHEDULED'] },
            approvalStatus: { $ne: 'REJECTED' },
            scheduledAt: { $gt: developmentWeeklySlotCutoff() },
          }).lean()
          : [];
        const candidates = new Map([...existingDrafts, ...drafts].map((draft) => [String(draft._id), draft]));
        for (const draft of candidates.values()) {
          if (draft.mediaAsset && typeof mediaModel?.findOne === 'function') {
            const mediaQuery = mediaModel.findOne({ _id: draft.mediaAsset, workspace: settings.workspace });
            const media = typeof mediaQuery?.select === 'function'
              ? await mediaQuery.select('status').lean()
              : await mediaQuery;
            if (media?.status !== 'AVAILABLE') {
              logger.info?.('Google Post weekly publication held for media review', { workspace, draft: String(draft._id), mediaStatus: media?.status ?? 'missing', reasonCode: media?.status === 'REJECTED' ? 'media_rejected' : 'media_pending_review' });
              continue;
            }
          }
          scheduled.push(await scheduleGeneratedDraft({ draft, settings, workspace: settings.workspace, userId: connection.user, now: runAt, operationModel, scheduleAction, draftModel, mediaModel, crossPublisher, mediaService }));
        }
      }
      const operations = settings.postMode === 'AUTOMATIC' && typeof operationModel.find === 'function' ? await operationModel.find({ workspace: settings.workspace, googleConnection: settings.googleConnection, accountId: settings.accountId, locationId: settings.locationId, status: { $in: ['SCHEDULED', 'QUEUED'] } }).sort({ scheduledAt: 1 }).limit(1).lean() : [];
      const scheduleStatus = calculateGooglePostScheduleStatus(settings, new Date(), generationLeadTimeMs, operations[0]?.scheduledAt ?? null);
      const skippedReason = skippedSlots[0]?.reasonCode ?? null;
      const result = { workspace, generated: drafts.length, draftIds: drafts.map((draft) => String(draft._id)).filter(Boolean), scheduled: scheduled.filter((item) => item.queued).length, deduplicated: scheduled.filter((item) => item.deduplicated).length, dueSlotCount, skipped: skippedSlots.length, skippedSlots, mode: settings.postMode, status: drafts.length || scheduled.length ? 'COMPLETED' : skippedSlots.length ? 'SKIPPED' : 'NO_DUE_SLOTS', ...(skippedReason ? { reasonCode: skippedReason } : {}) };
      const executionStatus = { lastResult: result.status === 'COMPLETED' ? 'SUCCESS' : result.status, lastError: skippedReason, generatedCount: drafts.length, ...scheduleStatus };
      if (result.status === 'COMPLETED') executionStatus.lastSuccessAt = runAt;
      await writeStatus(executionStatus);
      logger.info?.('Google Post weekly generation completed', result);
      results.push(result);
    } catch (error) {
      logger.warn?.('Google Post weekly generation failed', { workspace, errorName: error?.name, code: error?.code ?? 'weekly_generation_failed', errorMessage: String(error?.message ?? 'weekly generation failed').slice(0, 200) });
      await writeStatus({ lastResult: 'FAILED', lastError: error?.code ?? 'weekly_generation_failed' });
      results.push({ workspace, generated: 0, scheduled: 0, dueSlotCount, status: 'FAILED', reasonCode: error?.code ?? 'weekly_generation_failed' });
    } finally { await releaseRecoveryLock(redis, lockKey, token).catch(() => {}); }
  }
    if (settingsRows.length < pageSize) break;
    const nextId = settingsRows.at(-1)?._id;
    if (!nextId || String(nextId) === String(afterId)) {
      logger.warn?.('Google Post generation settings pagination stopped safely', { reasonCode: 'pagination_cursor_unavailable', pageSize });
      break;
    }
    afterId = nextId;
  }
  return results;
}

export function startGooglePostGenerationScheduler({ intervalMs = googlePostSchedulerIntervalMs(), run = async () => {}, logger = console } = {}) {
  const schedulerIntervalMs = normalizeGooglePostSchedulerIntervalMs(intervalMs);
  let running = false;
  const tick = async () => { if (running) return; running = true; try { await run(); } catch (error) { logger.warn?.('Google Post generation scheduler failed', { code: error?.code ?? 'generation_scheduler_failed' }); } finally { running = false; } };
  const timer = setInterval(tick, schedulerIntervalMs); timer.unref?.();
  // Run once at startup so a worker restart recovers missed weekly generation
  // without waiting for the next interval. Draft/slot checks remain the
  // idempotency boundary for repeated or concurrent runs.
  void tick();
  return { runNow: tick, stop: () => clearInterval(timer) };
}
