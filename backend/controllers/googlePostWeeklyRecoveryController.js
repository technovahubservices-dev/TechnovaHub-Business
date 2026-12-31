import { getJobQueue } from '../services/jobQueue.js';
import { generationSlotKey } from '../services/googlePostGenerationService.js';
import { FAILED_DECEMBER_WEEKLY_SLOT, validateDecemberWeeklyRecovery } from '../services/googlePostWeeklyRecoveryService.js';

export function createGooglePostWeeklyRecoveryController({ settingsModel, businessModel, linkModel, weeklyModel, manualModel, draftModel, mediaModel, operationModel } = {}) {
  return async (req, res) => {
    try {
      const workspace = String(req.tenant.businessId);
      const googleConnection = String(req.body?.connectionId || '');
      const accountId = String(req.body?.accountId || '');
      const locationId = String(req.body?.locationId || '');
      const slotKey = String(req.body?.generationSlotKey || '');
      const checked = await validateDecemberWeeklyRecovery({ workspace, googleConnection, accountId, locationId, slotKey, actorId: req.user._id, settingsModel, businessModel, linkModel, weeklyModel, manualModel, draftModel, mediaModel, operationModel });
      if (checked.status === 'DEDUPLICATED') return res.status(200).json({ recovery: checked.status, reasonCode: checked.reasonCode, draft: checked.draft });
      const queue = await getJobQueue();
      if (!queue) return res.status(503).json({ error: 'The recovery worker queue is unavailable.', code: 'weekly_recovery_queue_unavailable' });
      const jobId = `google-post-weekly-recovery-${workspace}-${slotKey}`;
      const job = await queue.add('GOOGLE_POST_WEEKLY_RECOVERY', { workspace, googleConnection, accountId, locationId, generationSlotKey: slotKey, actorId: String(req.user._id) }, { jobId, attempts: 1, removeOnComplete: 100, removeOnFail: 100 });
      return res.status(202).json({ recovery: 'QUEUED', jobId: job.id, scheduledAt: FAILED_DECEMBER_WEEKLY_SLOT.scheduledAt, publicationCreated: false });
    } catch (error) {
      return res.status(error.status || 503).json({ error: error.message || 'Weekly recovery was not accepted.', code: error.code || 'weekly_recovery_failed' });
    }
  };
}
