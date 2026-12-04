import mongoose from 'mongoose';
import ContentDraft from '../models/ContentDraft.js';
import GooglePostAutomationSettings from '../models/GooglePostAutomationSettings.js';
import GooglePostPublicationOperation from '../models/GooglePostPublicationOperation.js';
import { createScheduledAction } from '../services/scheduledActionService.js';
import { cancelGooglePostOperation, rescheduleGooglePostOperation } from '../services/googlePostReschedulingService.js';
import { inspectGooglePostScope, resolveGooglePostScope } from '../services/googlePostScope.js';
import { createHash } from 'node:crypto';

const scope = (req) => ({ workspace: req.tenant.businessId, connectionId: req.body?.connectionId || req.query.connectionId, accountId: req.body?.accountId || req.query.accountId, locationId: req.body?.locationId || req.query.locationId });
const key = (s, d) => createHash('sha256').update(`${s.workspace}:${s.connectionId}:${s.accountId}:${s.locationId}:${d}`).digest('hex');

export function createGooglePostSchedulingController() {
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
        if (!settings?.automaticPostsEnabled || settings.postMode !== 'AUTOMATIC' || settings.consentStatus !== 'GRANTED' || settings.consentVersion !== 'v1') return res.status(409).json({ error: 'Automatic post scheduling is not enabled.', code: 'automation_disabled' });
        const idempotencyKey = key(s, draft._id);
        const existing = await GooglePostPublicationOperation.findOne({ idempotencyKey }).lean();
        if (existing) return res.status(200).json({ operation: existing, deduplicated: true });
        const operation = await GooglePostPublicationOperation.create({ workspace: s.workspace, googleConnection: s.connectionId, accountId: s.accountId, locationId: s.locationId, draft: draft._id, idempotencyKey, scheduledAt: at, status: 'SCHEDULED', version: 1 });
        try {
          const action = await createScheduledAction({ workspace: s.workspace, createdBy: req.user._id, actionType: 'GOOGLE_POST_PUBLICATION', resourceType: 'GooglePostPublicationOperation', resourceId: String(operation._id), operationVersion: operation.version, scheduledAt: at, timezone: settings.timezone });
          const updated = await GooglePostPublicationOperation.findOneAndUpdate({ _id: operation._id, version: operation.version, status: 'SCHEDULED' }, { $set: { status: 'QUEUED', queueJobId: action.queueJobId } }, { new: true }).lean();
          return res.status(201).json({ operation: updated });
        } catch (error) {
          await GooglePostPublicationOperation.updateOne({ _id: operation._id, version: operation.version }, { $set: { status: 'BLOCKED', errorReason: 'queue_enqueue_failed' } }).catch(() => {});
          return next(error);
        }
      } catch (error) { return next(error); }
    },
    list: async (req, res, next) => { try { const s = scope(req); const inspection = await inspectGooglePostScope({ workspace: s.workspace, googleConnection: s.connectionId, accountId: s.accountId, locationId: s.locationId }); if (!inspection?.scope) { const messages = { connection_not_found: 'The selected Google connection is not available in this workspace.', connection_location_mismatch: 'The selected Google connection is not linked to this location.', location_not_linked: 'A business owner must link this Google location before viewing automation history.' }; return res.status(403).json({ error: messages[inspection?.reasonCode] || 'A linked Google location is required.', code: inspection?.reasonCode || 'location_scope_required' }); } return res.json({ operations: await GooglePostPublicationOperation.find({ workspace: s.workspace, googleConnection: s.connectionId, accountId: s.accountId, locationId: s.locationId }).sort('-updatedAt').lean() }); } catch (error) { return next(error); } },
    cancel: async (req, res, next) => { try { const s = scope(req); if (!await resolveGooglePostScope({ workspace: s.workspace, googleConnection: s.connectionId, accountId: s.accountId, locationId: s.locationId })) return res.status(403).json({ error: 'A linked Google location is required.' }); const owned = await GooglePostPublicationOperation.exists({ _id: req.params.id, workspace: s.workspace, googleConnection: s.connectionId, accountId: s.accountId, locationId: s.locationId }); if (!owned) return res.status(404).json({ error: 'Scheduled operation not found.' }); const operation = await cancelGooglePostOperation({ operationId: req.params.id, workspaceId: s.workspace }); return operation ? res.json({ operation }) : res.status(404).json({ error: 'Scheduled operation not found.' }); } catch (error) { return next(error); } },
    reschedule: async (req, res, next) => { try { const s = scope(req); if (!await resolveGooglePostScope({ workspace: s.workspace, googleConnection: s.connectionId, accountId: s.accountId, locationId: s.locationId })) return res.status(403).json({ error: 'A linked Google location is required.' }); const owned = await GooglePostPublicationOperation.exists({ _id: req.params.id, workspace: s.workspace, googleConnection: s.connectionId, accountId: s.accountId, locationId: s.locationId }); if (!owned) return res.status(404).json({ error: 'Scheduled operation not found.' }); const result = await rescheduleGooglePostOperation({ operationId: req.params.id, workspaceId: s.workspace, scheduledAt: req.body.scheduledAt, timezone: req.body.timezone || 'UTC' }); if (result.status === 'BLOCKED') return res.status(409).json({ error: result.reasonCode }); return res.json({ operation: result }); } catch (error) { return next(error); } },
  };
}
