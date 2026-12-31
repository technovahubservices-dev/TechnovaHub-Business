import Business from '../models/Business.js';
import GooglePostAutomationSettings from '../models/GooglePostAutomationSettings.js';
import GoogleConnection from '../models/GoogleConnection.js';
import { enqueueGooglePostWeeklyAutomationTest } from '../services/jobQueue.js';
import { resolveGooglePostScope } from '../services/googlePostScope.js';
import { isAIQuotaBypassAuthorized } from '../config/development.js';

const scope = (req) => ({ workspace: req.tenant.businessId, googleConnection: req.body?.connectionId || req.query?.connectionId, accountId: req.body?.accountId || req.query?.accountId, locationId: req.body?.locationId || req.query?.locationId });

export function createGooglePostWeeklyAutomationTestController({ settingsModel = GooglePostAutomationSettings, businessModel = Business, connectionModel = GoogleConnection, enqueue = enqueueGooglePostWeeklyAutomationTest, resolveScope = resolveGooglePostScope, now = () => new Date() } = {}) {
  return async (req, res) => {
    try {
      const s = scope(req);
      if (!s.googleConnection || !s.accountId || !s.locationId) return res.status(400).json({ error: 'Google location scope is required.', code: 'google_location_scope_required' });
      const business = await businessModel.findById(s.workspace).select('owner members').lean();
      if (!business || String(business.owner) !== String(req.user._id)) return res.status(403).json({ error: 'Only the workspace owner can run this test.', code: 'owner_required' });
      if (!isAIQuotaBypassAuthorized({ workspace: s.workspace, userId: req.user._id, business })) return res.status(404).json({ error: 'The temporary weekly automation test mode is not active for this workspace owner.', code: 'weekly_automation_test_disabled' });
      const connection = await connectionModel.findOne({ _id: s.googleConnection, workspace: s.workspace, credentials: { $exists: true }, disconnectPending: { $ne: true }, reconnectRequired: { $ne: true } }).select('_id user').lean();
      if (!connection || String(connection.user) !== String(business.owner)) return res.status(409).json({ error: 'The connected Google account is not owned by the workspace owner.', code: 'connection_owner_mismatch' });
      if (!await resolveScope(s)) return res.status(403).json({ error: 'Google location is not linked to this workspace.', code: 'location_not_linked' });
      const settings = await settingsModel.findOne(s).lean();
      const consentAcceptedAt = settings?.consentAcceptedAt ? new Date(settings.consentAcceptedAt) : null;
      const consentValid = settings?.consentStatus === 'GRANTED' && settings?.consentVersion === 'v1' && consentAcceptedAt && Number.isFinite(consentAcceptedAt.getTime()) && consentAcceptedAt <= now() && !settings?.consentRevokedAt;
      if (!settings || settings.postMode !== 'AUTOMATIC' || settings.automaticPostsEnabled !== true || settings.publishToGoogle === false || !consentValid) return res.status(409).json({ error: 'Enable automatic Google publishing with valid consent before running this test.', code: 'automatic_publishing_not_ready' });
      if (settings.publishToInstagram !== true || !settings.instagramConnection) return res.status(409).json({ error: 'Enable Instagram publishing with the connected Instagram account before running this test.', code: 'instagram_publishing_not_ready' });
      const job = await enqueue({ workspace: s.workspace, googleConnection: s.googleConnection, accountId: s.accountId, locationId: s.locationId, timezone: settings.timezone || 'UTC', ownerUserId: req.user._id });
      if (!job) return res.status(503).json({ error: 'The weekly test worker queue is unavailable.', code: 'weekly_automation_test_queue_unavailable' });
      return res.status(202).json({ status: 'QUEUED', testRunId: 'weekly-automation-test:v1', jobId: job.id, publicationCreated: false });
    } catch (error) {
      return res.status(error.status || 503).json({ error: error.message || 'Weekly automation test could not be queued.', code: error.code || 'weekly_automation_test_failed' });
    }
  };
}
