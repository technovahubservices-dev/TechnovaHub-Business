import mongoose from 'mongoose';
import ContentDraft from '../models/ContentDraft.js';
import GooglePostAutomationSettings from '../models/GooglePostAutomationSettings.js';
import GooglePostPublicationOperation from '../models/GooglePostPublicationOperation.js';
import { createScheduledAction } from '../services/scheduledActionService.js';
import { cancelGooglePostOperation, rescheduleGooglePostOperation } from '../services/googlePostReschedulingService.js';
import { inspectGooglePostScope, resolveGooglePostScope } from '../services/googlePostScope.js';
import { createHash } from 'node:crypto';
import { publishGooglePostOperation } from '../services/googlePostPublishingService.js';

const scope = (req) => ({ workspace: req.tenant.businessId, connectionId: req.body?.connectionId || req.query.connectionId, accountId: req.body?.accountId || req.query.accountId, locationId: req.body?.locationId || req.query.locationId });
const key = (s, d) => createHash('sha256').update(`${s.workspace}:${s.connectionId}:${s.accountId}:${s.locationId}:${d}`).digest('hex');

export function createGooglePostSchedulingController({ connectionService, crossPublisher = null, scheduleAction = createScheduledAction } = {}) {
  return {
    schedule: async (req, res, next) => {
      try {
        const s = scope(req);
        if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(400).json({ error: 'Invalid draft ID.' });
        const at = new Date(req.body.scheduledAt);
        if (!Number.isFinite(at.getTime()) || at <= new Date()) return res.status(400).json({ error: 'A future scheduledAt is required.' });
        const [draft, settings, link] = await Promise.all([
          ContentDraft.findOne({ _id: req.params.id, workspace: s.workspace, googleConnection: s.connectionId, accountId: s.accountId, locationId: s.locationId }).lean(),
          GooglePostAutomationSettings.findOne({ workspace: s.workspace, googleConnection: s.connectionId, accountId: s.accountId, locationId: s.locationId }).lean(),
          resolveGooglePostScope({ workspace: s.workspace, googleConnection: s.connectionId, accountId: s.accountId, locationId: s.locationId }),
        ]);
        if (!draft || !link) return res.status(404).json({ error: 'Draft or linked location not found.' });
        const consentAcceptedAt = settings?.consentAcceptedAt ? new Date(settings.consentAcceptedAt) : null;
        const automaticEligible = settings?.automaticPostsEnabled
          && settings.postMode === 'AUTOMATIC'
          && settings.consentStatus === 'GRANTED'
          && settings.consentVersion === 'v1'
          && consentAcceptedAt && Number.isFinite(consentAcceptedAt.getTime()) && consentAcceptedAt <= new Date()
          && !settings.consentRevokedAt;
        const manualSchedule = !automaticEligible;
        // Explicit approval is required for this user-triggered one-time
        // scheduling endpoint in every mode. The recurring background
        // scheduler uses scheduleGeneratedDraft directly and remains
        // consent-gated for automatic drafts.
        if (draft.approvalStatus !== 'APPROVED') return res.status(409).json({ error: 'Approve this draft before scheduling it.', code: 'draft_not_approved' });
        const cross = draft.instagramCrossPublish?.enabled === true ? draft.instagramCrossPublish : null;
        if (cross && manualSchedule) return res.status(409).json({ error: 'Instagram cross-publishing requires Automatic Publishing with valid consent.', code: 'instagram_cross_publish_requires_automatic' });
        let instagramPublication;
        if (cross) {
          if (!crossPublisher?.prepare) return res.status(503).json({ error: 'Instagram cross-publishing is not configured.', code: 'instagram_cross_publish_unavailable' });
          try {
            const prepared = await crossPublisher.prepare({
              workspaceId: s.workspace,
              userId: req.user._id,
              instagramConnectionId: cross.connection,
              googleConnectionId: s.connectionId,
              mediaAssetId: cross.mediaAsset,
              caption: draft.content,
              scheduledAt: at,
              draftId: draft._id,
            });
            instagramPublication = prepared.publication;
          } catch (error) {
            return res.status(Number(error?.status) || 409).json({ error: error?.message || 'Instagram cross-publishing could not be prepared.', code: error?.code || 'instagram_cross_publish_failed' });
          }
        }
        const idempotencyKey = key(s, draft._id);
        const existing = await GooglePostPublicationOperation.findOne({ idempotencyKey }).lean();
        if (existing) return res.status(200).json({ operation: existing, deduplicated: true, ...(instagramPublication ? { instagramPublication } : {}) });
        let operation;
        try {
          operation = await GooglePostPublicationOperation.create({ workspace: s.workspace, googleConnection: s.connectionId, accountId: s.accountId, locationId: s.locationId, draft: draft._id, idempotencyKey, scheduledAt: at, status: 'SCHEDULED', version: 1, operationType: manualSchedule ? 'MANUAL_CREATE' : 'CREATE' });
        } catch (error) {
          if (error?.code !== 11000) throw error;
          const duplicate = await GooglePostPublicationOperation.findOne({ idempotencyKey, workspace: s.workspace, googleConnection: s.connectionId, accountId: s.accountId, locationId: s.locationId }).lean();
          if (duplicate) return res.status(200).json({ operation: duplicate, deduplicated: true, ...(instagramPublication ? { instagramPublication } : {}) });
          throw error;
        }
        if (manualSchedule) return res.status(201).json({ operation, manualAuthorizationRequired: true });
        try {
          const action = await scheduleAction({ workspace: s.workspace, createdBy: req.user._id, actionType: 'GOOGLE_POST_PUBLICATION', resourceType: 'GooglePostPublicationOperation', resourceId: String(operation._id), operationVersion: operation.version, scheduledAt: at, timezone: settings.timezone });
          const updated = await GooglePostPublicationOperation.findOneAndUpdate({ _id: operation._id, version: operation.version, status: 'SCHEDULED' }, { $set: { status: 'QUEUED', queueJobId: action.queueJobId } }, { new: true }).lean();
          return res.status(201).json({ operation: updated, ...(instagramPublication ? { instagramPublication } : {}) });
        } catch (error) {
          await GooglePostPublicationOperation.updateOne({ _id: operation._id, version: operation.version }, { $set: { status: 'BLOCKED', errorReason: 'queue_enqueue_failed' } }).catch(() => {});
          return next(error);
        }
      } catch (error) { return next(error); }
    },
    publish: async (req, res, next) => {
      try {
        const s = scope(req);
        if (!connectionService) return res.status(503).json({ error: 'Google publishing is unavailable.', code: 'google_not_configured' });
        const owned = await GooglePostPublicationOperation.findOne({ _id: req.params.id, workspace: s.workspace, googleConnection: s.connectionId, accountId: s.accountId, locationId: s.locationId, operationType: 'MANUAL_CREATE', status: 'SCHEDULED' }).lean();
        if (!owned) return res.status(404).json({ error: 'Manual scheduled operation not found.' });
        const operation = await publishGooglePostOperation({ operationId: owned._id, workspaceId: s.workspace, expectedVersion: owned.version, connectionService, allowManual: true });
        if (operation.status === 'PUBLISHED') return res.json({ operation });
        return res.status(operation.status === 'BLOCKED' ? 409 : 502).json({ operation, error: operation.reasonCode || 'Manual publication failed.' });
      } catch (error) { return next(error); }
    },
    list: async (req, res, next) => { try { const s = scope(req); const inspection = await inspectGooglePostScope({ workspace: s.workspace, googleConnection: s.connectionId, accountId: s.accountId, locationId: s.locationId }); if (!inspection?.scope) { const messages = { connection_not_found: 'The selected Google connection is not available in this workspace.', connection_location_mismatch: 'The selected Google connection is not linked to this location.', location_not_linked: 'A business owner must link this Google location before viewing automation history.' }; return res.status(403).json({ error: messages[inspection?.reasonCode] || 'A linked Google location is required.', code: inspection?.reasonCode || 'location_scope_required' }); } return res.json({ operations: await GooglePostPublicationOperation.find({ workspace: s.workspace, googleConnection: s.connectionId, accountId: s.accountId, locationId: s.locationId }).sort('-updatedAt').lean() }); } catch (error) { return next(error); } },
    cancel: async (req, res, next) => { try { const s = scope(req); if (!await resolveGooglePostScope({ workspace: s.workspace, googleConnection: s.connectionId, accountId: s.accountId, locationId: s.locationId })) return res.status(403).json({ error: 'A linked Google location is required.' }); const owned = await GooglePostPublicationOperation.exists({ _id: req.params.id, workspace: s.workspace, googleConnection: s.connectionId, accountId: s.accountId, locationId: s.locationId }); if (!owned) return res.status(404).json({ error: 'Scheduled operation not found.' }); const operation = await cancelGooglePostOperation({ operationId: req.params.id, workspaceId: s.workspace }); return operation ? res.json({ operation }) : res.status(404).json({ error: 'Scheduled operation not found.' }); } catch (error) { return next(error); } },
    reschedule: async (req, res, next) => { try { const s = scope(req); if (!await resolveGooglePostScope({ workspace: s.workspace, googleConnection: s.connectionId, accountId: s.accountId, locationId: s.locationId })) return res.status(403).json({ error: 'A linked Google location is required.' }); const owned = await GooglePostPublicationOperation.exists({ _id: req.params.id, workspace: s.workspace, googleConnection: s.connectionId, accountId: s.accountId, locationId: s.locationId }); if (!owned) return res.status(404).json({ error: 'Scheduled operation not found.' }); const result = await rescheduleGooglePostOperation({ operationId: req.params.id, workspaceId: s.workspace, scheduledAt: req.body.scheduledAt, timezone: req.body.timezone || 'UTC' }); if (result.status === 'BLOCKED') return res.status(409).json({ error: result.reasonCode }); return res.json({ operation: result }); } catch (error) { return next(error); } },
  };
}
