import mongoose from 'mongoose';
import GooglePostAutomationSettings from '../models/GooglePostAutomationSettings.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import GoogleConnection from '../models/GoogleConnection.js';
import GooglePostPublicationOperation from '../models/GooglePostPublicationOperation.js';
import { isGoogleId } from './googleDirectoryController.js';
import { assertTimezone } from '../services/postTimezone.js';
import { calculateGooglePostScheduleStatus } from '../services/googlePostGenerationScheduler.js';
import { validateGenerationLeadTimeMinutes } from '../services/googlePostGenerationService.js';
import GooglePostWeeklyGeneration from '../models/GooglePostWeeklyGeneration.js';
import { automaticWeeklyWeekKey } from '../services/googlePostWeeklyGenerationGuard.js';
import InstagramConnection from '../models/InstagramConnection.js';
import ScheduledAction from '../models/ScheduledAction.js';
import InstagramPublication from '../models/InstagramPublication.js';

async function checkScope(req, values) {
  if (!values.googleConnection || !values.accountId || !values.locationId) return null;
  const [connection, link] = await Promise.all([
    GoogleConnection.findOne({ _id: values.googleConnection, workspace: values.workspace }).select('_id').lean(),
    GoogleLocationLink.findOne({ workspace: values.workspace, googleConnection: values.googleConnection, accountResource: `accounts/${values.accountId}`, locationResource: `accounts/${values.accountId}/locations/${values.locationId}`, status: 'linked' }).lean(),
  ]);
  return connection && link;
}
const safe = (s) => { if (!s) return s; const { _id, workspace, googleConnection, ...rest } = s; return { ...rest, _id, workspace, googleConnection }; };
const automationTarget = (req) => {
  const value = (key) => req.query?.[key] ?? req.body?.[key];
  const normalize = (part) => typeof part === 'string' ? part.split('/').at(-1) : part;
  return { workspace: req.tenant?.businessId, googleConnection: value('connectionId'), accountId: normalize(value('accountId')), locationId: normalize(value('locationId')) };
};
const targetFilter = ({ workspace, googleConnection, accountId, locationId }) => ({ workspace, googleConnection, accountId, locationId });
const targetInvalid = (values) => {
  if (!values.workspace || !mongoose.isObjectIdOrHexString(values.workspace)) return { status: 400, code: 'workspace_invalid', error: 'Select a valid workspace.' };
  if (!values.googleConnection || !mongoose.isObjectIdOrHexString(values.googleConnection)) return { status: 400, code: 'connection_invalid', error: 'Choose a valid Google connection.' };
  if (!isGoogleId(values.accountId) || !isGoogleId(values.locationId)) return { status: 400, code: 'location_invalid', error: 'Choose a valid Google account and location.' };
  return null;
};
const calendarInvalid = (body, strictWeekly = false) => {
  if (body.postingFrequency !== undefined && !['WEEKLY', 'CUSTOM'].includes(body.postingFrequency)) return { status: 400, code: 'posting_frequency_invalid', error: 'Choose a valid posting frequency.' };
  if (body.timezone !== undefined) { try { assertTimezone(body.timezone); } catch (error) { return { status: error.status ?? 400, code: error.code ?? 'timezone_invalid', error: error.message }; } }
  if (body.preferredPostingDays !== undefined && (!Array.isArray(body.preferredPostingDays) || body.preferredPostingDays.some((day) => !Number.isInteger(day) || day < 0 || day > 6))) return { status: 400, code: 'posting_days_invalid', error: 'Posting weekdays must be numbers from 0 through 6.' };
  if (body.preferredPostingTimes !== undefined && (!Array.isArray(body.preferredPostingTimes) || body.preferredPostingTimes.some((time) => typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)))) return { status: 400, code: 'posting_times_invalid', error: 'Posting times must use 24-hour HH:mm format.' };
  if (body.generationLeadTimeMinutes !== undefined) { try { validateGenerationLeadTimeMinutes(body.generationLeadTimeMinutes); } catch (error) { return { status: error.status ?? 400, code: error.code ?? 'generation_lead_time_invalid', error: error.message }; } }
  if (strictWeekly && (!Array.isArray(body.preferredPostingDays) || body.preferredPostingDays.length !== 1)) return { status: 400, code: 'weekly_day_required', error: 'Automatic weekly publishing requires exactly one weekday.' };
  if (strictWeekly && (!Array.isArray(body.preferredPostingTimes) || body.preferredPostingTimes.length !== 1)) return { status: 400, code: 'weekly_time_required', error: 'Automatic weekly publishing requires exactly one generation time.' };
  if (body.enabledContentCategories !== undefined && (!Array.isArray(body.enabledContentCategories) || body.enabledContentCategories.some((category) => typeof category !== 'string' || !category.trim() || category.length > 100))) return { status: 400, code: 'content_categories_invalid', error: 'Content categories must be non-empty text values.' };
  return null;
};
const hasTarget = (values) => values.googleConnection || values.accountId || values.locationId;
const completeTarget = (values) => values.googleConnection && values.accountId && values.locationId;
const validObjectId = (value) => value && mongoose.isObjectIdOrHexString(value);
const normalizeOptionalConnectionId = (value) => typeof value === 'string' && value.trim() === '' ? null : value;
async function validateInstagramTarget({ workspace, connectionId }) {
  if (!validObjectId(connectionId)) return { status: 400, code: 'instagram_connection_required', error: 'Connect a valid Instagram Professional account before enabling Instagram publishing.' };
  const connection = await InstagramConnection.findOne({ _id: connectionId, workspace, status: 'CONNECTED' }).select('_id instagramAccountId').lean();
  if (!connection || !String(connection.instagramAccountId || '').trim()) return { status: 409, code: 'instagram_connection_unavailable', error: 'The selected Instagram account is not connected or no longer eligible for publishing.' };
  return null;
}
async function findAutomationSettings(values) {
  if (completeTarget(values)) { const exact = await GooglePostAutomationSettings.findOne(targetFilter(values)).lean(); if (exact) return exact; }
  return GooglePostAutomationSettings.findOne({ workspace: values.workspace }).lean();
}
async function upsertAutomationSettings(values, update) {
  const exact = completeTarget(values);
  const filter = { workspace: values.workspace };
  const target = exact ? { googleConnection: values.googleConnection, accountId: values.accountId, locationId: values.locationId } : {};
  // Target fields are part of $set; repeating them in $setOnInsert causes
  // MongoDB error 40 (ConflictingUpdateOperators) during an upsert.
  const insert = { workspace: values.workspace };
  try {
    return await GooglePostAutomationSettings.findOneAndUpdate(filter, { $set: { ...target, ...update }, $setOnInsert: insert }, { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }).lean();
  } catch (error) {
    if (error?.code !== 11000) throw error;
    return GooglePostAutomationSettings.findOneAndUpdate(filter, { $set: { ...target, ...update } }, { new: true, runValidators: true }).lean();
  }
}
export async function cancelFutureWeeklyPublicationOperations(values, { operationModel = GooglePostPublicationOperation, scheduledActionModel = ScheduledAction, instagramPublicationModel = InstagramPublication, connectionState = mongoose.connection.readyState } = {}) {
  if (connectionState !== 1 || typeof operationModel.find !== 'function') return;
  const query = operationModel.find({
    ...targetFilter(values),
    operationType: { $ne: 'MANUAL_CREATE' },
    status: { $in: ['SCHEDULED', 'QUEUED'] },
    scheduledAt: { $gt: new Date() },
  });
  const operations = await (typeof query.select === 'function' ? query.select('_id version instagramPublication').lean() : query);
  for (const operation of operations ?? []) {
    const updated = await operationModel.findOneAndUpdate(
      { _id: operation._id, workspace: values.workspace, version: operation.version, status: { $in: ['SCHEDULED', 'QUEUED'] } },
      { $inc: { version: 1 }, $set: { status: 'BLOCKED', errorReason: 'automatic_publishing_disabled', queueJobId: null } },
      { new: true },
    ).lean();
    if (!updated) continue;
    if (operation.instagramPublication && typeof instagramPublicationModel?.updateOne === 'function') {
      await instagramPublicationModel.updateOne(
        { _id: operation.instagramPublication, workspace: values.workspace, status: 'SCHEDULED' },
        { $set: { status: 'CANCELLED', error: { code: 'automatic_publishing_disabled', message: 'The linked weekly Google automation was disabled before publication.' } } },
      );
    }
    await scheduledActionModel.updateOne(
      { workspace: values.workspace, resourceType: 'GooglePostPublicationOperation', resourceId: String(operation._id), actionType: 'GOOGLE_POST_PUBLICATION', operationVersion: operation.version, status: { $in: ['SCHEDULED', 'QUEUED'] } },
      { $set: { status: 'CANCELLED', queueJobId: null }, $inc: { operationVersion: 1 } },
    );
  }
}
async function refreshScheduleStatus(settings, values) {
  if (!settings) return settings;
  let earliestQueuedPublicationAt = settings.generationStatus?.earliestQueuedPublicationAt ?? null;
  if (completeTarget(values) && mongoose.connection.readyState === 1 && typeof GooglePostPublicationOperation.find === 'function') {
    const queued = await GooglePostPublicationOperation.find({ ...targetFilter(values), status: { $in: ['SCHEDULED', 'QUEUED'] } }).sort({ scheduledAt: 1 }).limit(1).lean();
    earliestQueuedPublicationAt = queued[0]?.scheduledAt ?? null;
  }
  const scheduleStatus = calculateGooglePostScheduleStatus(settings, new Date(), undefined, earliestQueuedPublicationAt);
  const weekKey = automaticWeeklyWeekKey({ scheduledAt: new Date(), timezone: settings.timezone || 'Asia/Kolkata' });
  const weekly = await GooglePostWeeklyGeneration.findOne({ workspace: values.workspace, weekKey }).select('textState imageState').lean().catch(() => null);
  return { ...settings, generationStatus: { ...(settings.generationStatus ?? {}), ...scheduleStatus }, weeklyAllowance: { weekKey, textRemaining: weekly?.textState && weekly.textState !== 'NOT_STARTED' ? 0 : 1, imageRemaining: weekly?.imageState && weekly.imageState !== 'NOT_STARTED' ? 0 : 1 } };
}
function automationError(res, error, fallback) {
  const validation = error instanceof mongoose.Error.ValidationError || error instanceof mongoose.Error.CastError;
  const status = error?.status ?? (validation ? 400 : error?.code === 11000 ? 409 : 503);
  const code = validation ? 'settings_invalid' : error?.code === 11000 ? 'settings_conflict' : 'settings_unavailable';
  const stackLocation = typeof error?.stack === 'string' ? error.stack.split('\n')[1]?.trim() : undefined;
  console.error('Google Post automation request failed', {
    operation: 'google_post_automation_settings',
    stage: 'settings',
    status,
    code,
    mongoCode: typeof error?.code === 'number' ? error.code : undefined,
    errorName: error?.name,
    stackLocation,
  });
  return res.status(status).json({ error: status >= 500 ? fallback : error?.message ?? fallback, code });
}
export function createGooglePostAutomationController() {
  const get = async (req, res) => {
    try {
      const values = automationTarget(req);
      if (hasTarget(values)) {
        if (!completeTarget(values)) return res.status(400).json({ error: 'Choose a Google connection, account and location.', code: 'location_scope_required' });
        const invalid = targetInvalid(values); if (invalid) return res.status(invalid.status).json({ error: invalid.error, code: invalid.code });
        if (!await checkScope(req, values)) return res.status(403).json({ error: 'The selected Google location is not linked to this connection.', code: 'location_not_linked' });
      }
      const persisted = await findAutomationSettings(values) ?? await upsertAutomationSettings(values, {});
      return res.json({ settings: safe(await refreshScheduleStatus(persisted, values)) });
    } catch (error) { return automationError(res, error, 'Google Post automation settings are temporarily unavailable.'); }
  };
  const update = async (req, res) => {
    try {
      if (req.tenant.role !== 'business_owner') return res.status(403).json({ error: 'Business owner access is required.', code: 'owner_required' });
      const values = automationTarget(req); const invalid = targetInvalid(values); if (invalid) return res.status(invalid.status).json({ error: invalid.error, code: invalid.code });
      if (!await checkScope(req, values)) return res.status(403).json({ error: 'The selected Google location is not linked to this connection.', code: 'location_not_linked' });
      const body = req.body ?? {}; const calendarError = calendarInvalid(body, false); if (calendarError) return res.status(calendarError.status).json({ error: calendarError.error, code: calendarError.code });
      if (body.postMode !== undefined && !['AUTOMATIC', 'SUGGESTIONS_ONLY'].includes(body.postMode)) return res.status(400).json({ error: 'Invalid post mode.', code: 'post_mode_invalid' });
      if (body.consentVersion !== undefined && body.consentVersion !== 'v1') return res.status(400).json({ error: 'Unsupported consent version.', code: 'consent_version_invalid' });
      if (body.consentAcceptedAt !== undefined && Number.isNaN(new Date(body.consentAcceptedAt).getTime())) return res.status(400).json({ error: 'Invalid consent timestamp.', code: 'consent_timestamp_invalid' });
      const current = await findAutomationSettings(values);
      const effectiveFrequency = body.postingFrequency ?? current?.postingFrequency ?? 'WEEKLY';
      const effectiveMode = body.postMode ?? current?.postMode ?? 'SUGGESTIONS_ONLY';
      const effectiveInstagramPublishing = body.publishToInstagram ?? current?.publishToInstagram ?? false;
      const requestedInstagramConnection = body.instagramConnection === undefined
        ? normalizeOptionalConnectionId(current?.instagramConnection)
        : normalizeOptionalConnectionId(body.instagramConnection);
      if (effectiveFrequency === 'CUSTOM' && ['AUTOMATIC', 'SUGGESTIONS_ONLY'].includes(effectiveMode)) return res.status(400).json({ error: 'Recurring AI generation supports WEEKLY frequency only.', code: 'recurring_frequency_weekly_required' });
      if (body.automaticPostsEnabled === true && (!current || current.consentStatus !== 'GRANTED' || current.consentVersion !== 'v1' || !current.consentAcceptedAt || current.consentRevokedAt)) return res.status(400).json({ error: 'Use the explicit consent action before enabling automatic publishing.', code: 'consent_required' });
      if (effectiveInstagramPublishing) {
        const instagramError = await validateInstagramTarget({ workspace: values.workspace, connectionId: requestedInstagramConnection });
        if (instagramError) return res.status(instagramError.status).json({ error: instagramError.error, code: instagramError.code });
      }
      if ((body.automaticPostsEnabled === true || body.postMode === 'AUTOMATIC' || current?.automaticPostsEnabled === true) && (calendarInvalid({ ...current, ...body }, true))) { const strictError = calendarInvalid({ ...current, ...body }, true); return res.status(strictError.status).json({ error: strictError.error, code: strictError.code }); }
      const disablingAutomaticPublishing = current?.automaticPostsEnabled === true
        && (body.automaticPostsEnabled === false || body.postMode === 'SUGGESTIONS_ONLY' || body.publishToGoogle === false);
      if (disablingAutomaticPublishing) await cancelFutureWeeklyPublicationOperations(values);
      const updateValues = { updatedBy: req.user._id, googleConnection: values.googleConnection, accountId: values.accountId, locationId: values.locationId };
      for (const field of ['postingFrequency', 'preferredPostingDays', 'preferredPostingTimes', 'timezone', 'generationLeadTimeMinutes', 'enabledContentCategories', 'imageAutomationEnabled', 'publishToGoogle', 'publishToInstagram']) if (body[field] !== undefined) updateValues[field] = body[field];
      if (body.instagramConnection !== undefined) updateValues.instagramConnection = requestedInstagramConnection;
      if (body.postMode !== undefined) updateValues.postMode = body.postMode;
      if (body.automaticPostsEnabled !== undefined) updateValues.automaticPostsEnabled = body.automaticPostsEnabled;
      if (body.automaticPostsEnabled === true) updateValues.postMode = 'AUTOMATIC';
      if (body.automaticPostsEnabled === false) { updateValues.automaticPostsEnabled = false; updateValues.postMode = 'SUGGESTIONS_ONLY'; updateValues.consentStatus = 'REVOKED'; updateValues.consentRevokedAt = new Date(); }
      const persisted = await upsertAutomationSettings(values, updateValues);
      return res.json({ settings: safe(await refreshScheduleStatus(persisted, values)) });
    } catch (error) { return automationError(res, error, 'Google Post automation settings could not be saved.'); }
  };
  const consent = async (req, res) => {
    try {
      if (req.tenant.role !== 'business_owner') return res.status(403).json({ error: 'Business owner access is required.', code: 'owner_required' });
      const values = automationTarget(req); const invalid = targetInvalid(values); if (invalid) return res.status(invalid.status).json({ error: invalid.error, code: invalid.code });
      if (req.body?.consent !== true || req.body?.consentVersion !== 'v1') return res.status(400).json({ error: 'Valid explicit consent is required.', code: 'consent_required' });
      if (!await checkScope(req, values)) return res.status(403).json({ error: 'The selected Google location is not linked to this connection.', code: 'location_not_linked' });
      return res.json({ settings: safe(await upsertAutomationSettings(values, { automaticPostsEnabled: true, postMode: 'AUTOMATIC', consentStatus: 'GRANTED', consentVersion: 'v1', consentAcceptedAt: new Date(), consentRevokedAt: null, updatedBy: req.user._id })) });
    } catch (error) { return automationError(res, error, 'Google Post consent could not be saved.'); }
  };
  const revoke = (req, res) => {
    req.body = { ...(req.body ?? {}), automaticPostsEnabled: false };
    return update(req, res);
  };
  const operations = async (req, res) => {
    try {
      const values = automationTarget(req); const invalid = targetInvalid(values); if (invalid) return res.status(invalid.status).json({ error: invalid.error, code: invalid.code });
      if (!await checkScope(req, values)) return res.status(403).json({ error: 'The selected Google location is not linked to this connection.', code: 'location_not_linked' });
      return res.json({ operations: await GooglePostPublicationOperation.find(targetFilter(values)).sort('-updatedAt').limit(100).lean() });
    } catch (error) { return automationError(res, error, 'Google Post publication history is temporarily unavailable.'); }
  };
  return { get, update, consent, revoke, operations };
}
