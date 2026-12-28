import WorkspaceAISettings from '../models/WorkspaceAISettings.js';
import { recordAudit } from '../services/auditService.js';
import mongoose from 'mongoose';
import GoogleReview from '../models/GoogleReview.js';
import ReviewReplyDraft from '../models/ReviewReplyDraft.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import { suggestionBlockReason } from '../services/reviewReplyEligibilityService.js';
import { enqueueReviewDraftBackfill, linkedReviewLocation } from '../services/reviewReplyBackfillService.js';
import AutomaticReviewPublishingOperation from '../models/AutomaticReviewPublishingOperation.js';
import AutomaticReviewReplyProcessing from '../models/AutomaticReviewReplyProcessing.js';
import { classifyPublishingFailures } from '../services/reviewPublishingStatusService.js';

const generationPreferenceKeys = new Set(['targetAudience', 'visualStyle', 'brandIdentity', 'brandAssets']);
const normalizeGenerationPreferences = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const output = {};
  for (const key of generationPreferenceKeys) {
    if (value[key] === undefined) continue;
    if (key === 'brandAssets') {
      if (!Array.isArray(value[key]) || value[key].some((item) => typeof item !== 'string' || item.length > 240)) return null;
      output[key] = value[key].map((item) => item.trim()).filter(Boolean).slice(0, 8);
      continue;
    }
    if (typeof value[key] !== 'string' || value[key].length > 500) return null;
    output[key] = value[key].trim();
  }
  return output;
};

const safe = (doc) => ({
  workspace: doc.workspace, reviewReplyMode: doc.reviewReplyMode, automaticRepliesEnabled: doc.automaticRepliesEnabled,
  syncEnabled: doc.syncEnabled, aiDraftGenerationEnabled: doc.aiDraftGenerationEnabled,
  eligibleRatings: doc.eligibleRatings, excludedReviewConditions: doc.excludedReviewConditions,
  replyTone: doc.replyTone, businessContext: doc.businessContext, generationPreferences: doc.generationPreferences ?? {}, consentStatus: doc.consentStatus,
  consentAcceptedBy: doc.consentAcceptedBy, consentAcceptedAt: doc.consentAcceptedAt, consentVersion: doc.consentVersion,
  enabledAt: doc.enabledAt, disabledAt: doc.disabledAt, updatedAt: doc.updatedAt,
});

export function createAISettingsController() {
  const workspace = (req) => req.workspace?._id;
  return {
    get: async (req, res) => {
      const id = workspace(req);
      if (!id || !mongoose.isObjectIdOrHexString(id)) return res.status(404).json({ error: 'Active workspace is required.', code: 'workspace_required' });
      try {
        const settings = await WorkspaceAISettings.findOneAndUpdate(
          { workspace: id },
          { $setOnInsert: { workspace: id, updatedBy: req.user._id } },
          { returnDocument: 'after', upsert: true, setDefaultsOnInsert: true, runValidators: true },
        ).lean();
        return res.json({ settings: safe(settings) });
      } catch (error) {
        console.error('AI settings retrieval failed', { name: error?.name, code: error?.code, workspace: String(id) });
        return res.status(500).json({ error: 'Unable to load AI review settings.', code: 'ai_settings_load_failed' });
      }
    },
    publishingStatus: async (req, res) => {
      const id = workspace(req);
      if (!id || !mongoose.isObjectIdOrHexString(id)) return res.status(404).json({ error: 'Active workspace is required.', code: 'workspace_required' });
      const operations = await AutomaticReviewPublishingOperation.find({ workspace: id, status: { $in: ['FAILED', 'UNCERTAIN', 'PUBLISHED'] } }).select('status errorCode providerStatus providerCode updatedAt completedAt workspace accountId locationId reviewId').sort('-updatedAt').limit(25).lean();
      const failedOperations = operations.filter((item) => item.status === 'FAILED');
      const scopes = failedOperations.map((item) => ({ workspace: id, accountId: item.accountId, locationId: item.locationId, reviewId: item.reviewId }));
      const [reviews, processing] = scopes.length ? await Promise.all([
        GoogleReview.find({ $or: scopes }).select('workspace accountId locationId reviewId reply updateTime lastSyncedAt updatedAt').lean(),
        AutomaticReviewReplyProcessing.find({ $or: scopes }).select('workspace accountId locationId reviewId status reasonCode updatedAt').lean(),
      ]) : [[], []];
      const classification = classifyPublishingFailures({ failedOperations, reviews, processing });
      const recent = operations.map(({ status, errorCode, updatedAt, completedAt }) => ({ status, errorCode, updatedAt, completedAt }));
      return res.json({
        status: operations[0]?.status ?? 'IDLE',
        failures: classification.historicalFailures,
        historicalFailures: classification.historicalFailures,
        recovered: classification.recovered,
        notFound: classification.notFound,
        actionableUnresolved: classification.actionableUnresolved,
        actionableUnresolvedVerified: classification.actionableUnresolvedVerified,
        uncertain: operations.filter((item) => item.status === 'UNCERTAIN').length,
        recent,
      });
    },
    update: async (req, res) => {
      if (req.workspace.role !== 'business_owner') return res.status(403).json({ error: 'Workspace owner access is required.' });
      const body = req.body ?? {}; const automatic = body.reviewReplyMode === 'AUTOMATIC' || body.automaticRepliesEnabled === true;
      if (body.syncEnabled !== undefined && typeof body.syncEnabled !== 'boolean') return res.status(400).json({ error: 'syncEnabled must be boolean.' });
      if (body.aiDraftGenerationEnabled !== undefined && typeof body.aiDraftGenerationEnabled !== 'boolean') return res.status(400).json({ error: 'aiDraftGenerationEnabled must be boolean.' });
      if (body.reviewReplyMode !== undefined && !['SUGGESTIONS_ONLY', 'AUTOMATIC'].includes(body.reviewReplyMode)) return res.status(400).json({ error: 'Invalid review reply mode.' });
      const ratings = body.eligibleRatings;
      if (ratings !== undefined && (!Array.isArray(ratings) || !ratings.length || ratings.some((v) => !Number.isInteger(v) || v < 1 || v > 5))) return res.status(400).json({ error: 'Eligible ratings must contain integers from 1 to 5.' });
      if (body.businessContext !== undefined && (typeof body.businessContext !== 'string' || body.businessContext.length > 2000)) return res.status(400).json({ error: 'Business context is too long.' });
      const generationPreferences = body.generationPreferences === undefined ? undefined : normalizeGenerationPreferences(body.generationPreferences);
      if (body.generationPreferences !== undefined && !generationPreferences) return res.status(400).json({ error: 'Invalid generation preferences.' });
      if (body.replyTone !== undefined && !['PROFESSIONAL', 'FRIENDLY', 'WARM', 'CONCISE'].includes(body.replyTone)) return res.status(400).json({ error: 'Invalid reply tone.' });
      if (body.excludedReviewConditions !== undefined && (!Array.isArray(body.excludedReviewConditions) || body.excludedReviewConditions.some((v) => typeof v !== 'string' || v.length > 80))) return res.status(400).json({ error: 'Invalid excluded review conditions.' });
      if (automatic && body.consent !== true) return res.status(400).json({ error: 'Explicit consent is required to enable automatic replies.', code: 'consent_required' });
      if (automatic && process.env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED !== 'true') return res.status(409).json({ error: 'Automatic publishing is disabled by the server.', code: 'publishing_disabled' });
      const id = workspace(req); const now = new Date(); const update = { updatedBy: req.user._id };
      if (body.reviewReplyMode !== undefined) update.reviewReplyMode = body.reviewReplyMode;
      if (automatic) Object.assign(update, { automaticRepliesEnabled: true, consentStatus: 'GRANTED', consentAcceptedBy: req.user._id, consentAcceptedAt: now, consentVersion: 'v1', enabledAt: now, disabledAt: null });
      if (body.syncEnabled !== undefined) update.syncEnabled = body.syncEnabled;
      if (body.aiDraftGenerationEnabled !== undefined) update.aiDraftGenerationEnabled = body.aiDraftGenerationEnabled;
      if (ratings !== undefined) update.eligibleRatings = ratings;
      for (const key of ['excludedReviewConditions', 'replyTone', 'businessContext']) if (body[key] !== undefined) update[key] = body[key];
      if (generationPreferences !== undefined) update.generationPreferences = generationPreferences;
      if (!automatic) Object.assign(update, { reviewReplyMode: 'SUGGESTIONS_ONLY', consentStatus: 'REVOKED', disabledAt: now, automaticRepliesEnabled: false });
      const settings = await WorkspaceAISettings.findOneAndUpdate({ workspace: id }, { $set: update, $setOnInsert: { workspace: id } }, { returnDocument: 'after', upsert: true, runValidators: true }).lean();
      void recordAudit({ workspace: id, actor: req.user._id, action: 'ai.review_settings_updated', resourceType: 'workspace_ai_settings', resourceId: id }).catch(() => {});
      return res.json({ settings: safe(settings) });
    },
    evaluate: async (req, res) => {
      if (req.workspace.role !== 'business_owner') return res.status(403).json({ error: 'Workspace owner access is required.' });
      if (!mongoose.isObjectIdOrHexString(req.body?.reviewId)) return res.status(400).json({ error: 'A valid review ID is required.' });
      const workspaceId = workspace(req); const review = await GoogleReview.findOne({ _id: req.body.reviewId, workspace: workspaceId, ...(req.body.connectionId ? { googleConnection: req.body.connectionId } : {}) }).lean();
      if (!review) return res.status(404).json({ error: 'Review not found.' });
      if (req.body.connectionId && String(review.googleConnection) !== String(req.body.connectionId)) return res.status(403).json({ error: 'Review connection does not match the selected connection.' });
      const link = await GoogleLocationLink.findOne({ workspace: workspaceId, googleConnection: review.googleConnection, accountResource: `accounts/${review.accountId}`, locationResource: `accounts/${review.accountId}/locations/${review.locationId}`, status: 'linked' }).select('_id').lean();
      if (!link) return res.status(403).json({ error: 'Review location is not linked to this workspace connection.' });
      const settings = await WorkspaceAISettings.findOne({ workspace: workspaceId }).lean();
      const draft = await ReviewReplyDraft.findOne({ workspace: workspaceId, googleConnection: review.googleConnection, accountId: review.accountId, locationId: review.locationId, reviewId: review.reviewId, status: { $in: ['PENDING', 'GENERATED', 'APPROVED', 'PUBLISHED'] } }).sort('-createdAt').lean();
      const reasonCode = suggestionBlockReason(review, settings) || (draft ? 'already_processed' : null);
      const reasons = { ai_generation_disabled: 'AI draft generation is disabled.', already_replied: 'A Google reply already exists.', invalid_review: 'A valid star rating is required.', already_processed: 'An existing draft is available.' };
      return res.json({ eligibility: { eligible: !reasonCode, draftEligible: !reasonCode, automaticEligible: false, approvalRequired: true, reasonCode, reason: reasons[reasonCode] ?? 'This review can receive an AI suggestion for manual approval.' } });
    },
    process: async (req, res) => {
      if (req.workspace.role !== 'business_owner') return res.status(403).json({ error: 'Workspace owner access is required.' });
      if (!mongoose.isObjectIdOrHexString(req.body?.reviewId)) return res.status(400).json({ error: 'A valid review ID is required.' });
      const review = await GoogleReview.findOne({ _id: req.body.reviewId, workspace: workspace(req), ...(req.body.connectionId ? { googleConnection: req.body.connectionId } : {}) }).lean();
      if (!review) return res.status(404).json({ error: 'Review not found.' });
      const scope = { workspace: String(workspace(req)), accountId: review.accountId, locationId: review.locationId, connectionId: String(review.googleConnection), reviewId: review.reviewId };
      if (!await linkedReviewLocation(scope)) return res.status(403).json({ error: 'Review location is not linked to this workspace connection.' });
      const job = await enqueueReviewDraftBackfill(scope).catch(() => null);
      if (!job?.id) return res.status(503).json({ error: 'The background draft queue is unavailable.' });
      return res.status(202).json({ processing: { status: 'QUEUED', jobId: job.id } });
    },
    searchReviews: async (req, res) => {
      if (req.workspace.role !== 'business_owner') return res.status(403).json({ error: 'Workspace owner access is required.' });
      const name = typeof req.query.reviewerName === 'string' ? req.query.reviewerName.trim().slice(0, 100) : '';
      const date = typeof req.query.date === 'string' ? req.query.date.trim() : '';
      if (!name || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Reviewer name and a valid review date are required.' });
      const start = new Date(`${date}T00:00:00.000Z`); const end = new Date(start.getTime() + 86400000);
      if (Number.isNaN(start.getTime())) return res.status(400).json({ error: 'Review date is invalid.' });
      const workspaceId = workspace(req);
      const rows = await GoogleReview.find({ workspace: workspaceId, reviewerName: name, createTime: { $gte: start, $lt: end } }).select('_id reviewerName createTime reply accountId locationId googleConnection reviewId').limit(20).lean();
      const results = [];
      for (const row of rows) {
        const link = await GoogleLocationLink.exists({ workspace: workspaceId, googleConnection: row.googleConnection, accountResource: `accounts/${row.accountId}`, locationResource: `accounts/${row.accountId}/locations/${row.locationId}`, status: 'linked' });
        if (!link) continue;
        const draft = await ReviewReplyDraft.exists({ workspace: workspaceId, googleConnection: row.googleConnection, accountId: row.accountId, locationId: row.locationId, reviewId: row.reviewId, status: { $in: ['PENDING', 'GENERATED', 'APPROVED', 'PUBLISHED'] } });
        results.push({ _id: row._id, reviewerName: row.reviewerName, createTime: row.createTime, reply: row.reply ?? null, hasDraft: Boolean(draft) });
      }
      return res.json({ reviews: results });
    },
  };
}
