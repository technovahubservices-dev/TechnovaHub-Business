import Business from '../models/Business.js';
import GoogleConnection from '../models/GoogleConnection.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import GooglePostAutomationSettings from '../models/GooglePostAutomationSettings.js';
import GooglePostWeeklyGeneration from '../models/GooglePostWeeklyGeneration.js';
import GooglePostManualTestGeneration from '../models/GooglePostManualTestGeneration.js';
import ContentDraft from '../models/ContentDraft.js';
import GoogleDriveMedia from '../models/GoogleDriveMedia.js';
import GooglePostPublicationOperation from '../models/GooglePostPublicationOperation.js';
import { generationSlotKey } from './googlePostGenerationService.js';
import { isProductionAIQuotaTestAuthorized } from '../config/development.js';

export const FAILED_DECEMBER_WEEKLY_SLOT = Object.freeze({
  // The scheduler's generation lead time is 15 minutes before publication.
  generationAt: new Date('2026-12-31T06:41:00.000Z'),
  scheduledAt: new Date('2026-12-31T06:56:00.000Z'),
  weekKey: '2026-W53',
});

const failedStates = new Set(['UNCERTAIN', 'FAILED']);
const activePublicationStates = ['SCHEDULED', 'QUEUED', 'PUBLISHING', 'PUBLISHED', 'FAILED', 'UNCERTAIN', 'RECONCILIATION_PENDING', 'BLOCKED'];

const recoveryError = (message, code = 'weekly_recovery_invalid', status = 409) => Object.assign(new Error(message), { code, status });

export async function validateDecemberWeeklyRecovery({ workspace, googleConnection, accountId, locationId, slotKey, actorId, now = new Date(), settingsModel = GooglePostAutomationSettings, connectionModel = GoogleConnection, businessModel = Business, linkModel = GoogleLocationLink, weeklyModel = GooglePostWeeklyGeneration, manualModel = GooglePostManualTestGeneration, draftModel = ContentDraft, mediaModel = GoogleDriveMedia, operationModel = GooglePostPublicationOperation } = {}) {
  if (!workspace || !googleConnection || !accountId || !locationId || !slotKey) throw recoveryError('Complete Google target and generation slot identity are required.', 'weekly_recovery_scope_required', 400);
  const business = await businessModel.findById(workspace).select('owner members').lean();
  if (!business) throw recoveryError('Workspace was not found.', 'weekly_recovery_workspace_missing', 404);
  const actor = String(actorId || '');
  const actorIsOwner = actor && actor === String(business.owner || '');
  const actorIsAdministrator = Array.isArray(business.members)
    && business.members.some((member) => String(member?.user || '') === actor && member?.role === 'administrator');
  if (!actorIsOwner && !actorIsAdministrator) throw recoveryError('Owner or administrator authorization is required.', 'weekly_recovery_admin_required', 403);
  const connection = await connectionModel.findOne({ _id: googleConnection, workspace, credentials: { $exists: true }, disconnectPending: { $ne: true }, reconnectRequired: { $ne: true } }).select('_id workspace user').lean();
  if (!connection) throw recoveryError('The Google connection is unavailable.', 'weekly_recovery_connection_unavailable', 409);
  if (String(connection.user) !== String(business.owner)) throw recoveryError('The configured Google connection is not owned by the workspace owner.', 'weekly_recovery_owner_connection_mismatch', 409);
  if (!isProductionAIQuotaTestAuthorized({ workspace, userId: connection.user, business, now })) throw recoveryError('The production AI quota test mode is disabled, expired, or scoped to another workspace owner.', 'weekly_recovery_test_mode_inactive', 404);

  const settings = await settingsModel.findOne({ workspace, googleConnection, accountId, locationId }).lean();
  if (!settings || settings.postingFrequency !== 'WEEKLY' || settings.postMode !== 'AUTOMATIC' || settings.automaticPostsEnabled !== true) throw recoveryError('The exact target is not an enabled automatic weekly automation.', 'weekly_recovery_settings_invalid', 409);
  const consentAcceptedAt = settings.consentAcceptedAt ? new Date(settings.consentAcceptedAt) : null;
  if (settings.consentStatus !== 'GRANTED' || settings.consentVersion !== 'v1' || !consentAcceptedAt || consentAcceptedAt > now || settings.consentRevokedAt) throw recoveryError('Automatic publishing consent is not currently valid.', 'weekly_recovery_consent_invalid', 409);
  const link = await linkModel.findOne({ workspace, googleConnection, accountResource: `accounts/${accountId}`, locationResource: `accounts/${accountId}/locations/${locationId}`, status: 'linked' }).select('_id').lean();
  if (!link) throw recoveryError('The Google location is not linked to this workspace connection.', 'weekly_recovery_location_not_linked', 409);

  const expectedSlotKey = generationSlotKey({ workspace, googleConnection, accountId, locationId, scheduledAt: FAILED_DECEMBER_WEEKLY_SLOT.scheduledAt, topicType: 'STANDARD' });
  if (String(slotKey) !== expectedSlotKey) throw recoveryError('The requested generation slot does not match the fixed Dec 31, 2026 weekly slot.', 'weekly_recovery_slot_mismatch', 409);
  const weekly = await weeklyModel.findOne({ workspace, weekKey: FAILED_DECEMBER_WEEKLY_SLOT.weekKey }).lean();
  if (!weekly || String(weekly.generationSlotKey || '') !== expectedSlotKey || !failedStates.has(weekly.textState) || weekly.geminiResponse) throw recoveryError('The weekly claim is not an eligible failed or uncertain Gemini attempt for this exact slot.', 'weekly_recovery_claim_not_eligible', 409);

  const existingDraft = await draftModel.findOne({ workspace, googleConnection, accountId, locationId, generationSlotKey: expectedSlotKey }).lean();
  if (existingDraft) return { status: 'DEDUPLICATED', reasonCode: 'draft_already_exists', draft: existingDraft, connection, settings, business, slotKey: expectedSlotKey };
  const existingMedia = await mediaModel.findOne({ workspace, googleConnection, accountId, locationId, generationKey: expectedSlotKey, source: 'AI_GENERATED' }).lean();
  if (existingMedia) throw recoveryError('An AI-generated image already exists for this weekly slot.', 'weekly_recovery_image_exists', 409);
  const existingOperations = await operationModel.findOne({ workspace, googleConnection, accountId, locationId, scheduledAt: FAILED_DECEMBER_WEEKLY_SLOT.scheduledAt, status: { $in: activePublicationStates } }).lean();
  if (existingOperations) throw recoveryError('A publication operation already exists for this weekly slot.', 'weekly_recovery_publication_exists', 409);
  const existingRecovery = await manualModel.findOne({ workspace, generationSlotKey: expectedSlotKey }).lean();
  if (existingRecovery) throw recoveryError('This one-time weekly recovery has already started or completed.', 'weekly_recovery_already_started', 409);
  return { status: 'READY', connection, settings, business, slotKey: expectedSlotKey, weeklyRecordId: weekly._id };
}

export async function recoverDecemberWeeklySlot({ generationService, ...input } = {}) {
  if (!generationService?.generate) throw recoveryError('Generation service is unavailable.', 'weekly_recovery_service_unavailable', 503);
  const checked = await validateDecemberWeeklyRecovery(input);
  if (checked.status === 'DEDUPLICATED') return checked;
  const draft = await generationService.generate({
    workspace: input.workspace,
    googleConnection: input.googleConnection,
    accountId: input.accountId,
    locationId: input.locationId,
    type: 'STANDARD',
    category: checked.settings.enabledContentCategories?.[0] || 'general',
    scheduledAt: FAILED_DECEMBER_WEEKLY_SLOT.scheduledAt,
    timezone: checked.settings.timezone || 'UTC',
    userId: checked.connection.user,
    slotKey: checked.slotKey,
    automaticWeekly: true,
    weeklyWeekKey: FAILED_DECEMBER_WEEKLY_SLOT.weekKey,
    brandingMode: 'WEEKLY_COMPLETE_POSTER',
    testingQuotaBypass: true,
  });
  return { status: 'GENERATED', draft, slotKey: checked.slotKey, publicationCreated: false };
}
