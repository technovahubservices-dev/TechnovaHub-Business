import WorkspaceAISettings from '../models/WorkspaceAISettings.js';
import { recordAudit } from '../services/auditService.js';
import mongoose from 'mongoose';
import GoogleReview from '../models/GoogleReview.js';
import ReviewReplyDraft from '../models/ReviewReplyDraft.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import { evaluateReviewEligibility } from '../services/reviewReplyEligibilityService.js';
import { processAutomaticReviewReply } from '../services/automaticReviewReplyService.js';

const safe = (doc) => ({
  workspace: doc.workspace, reviewReplyMode: doc.reviewReplyMode, automaticRepliesEnabled: doc.automaticRepliesEnabled,
  syncEnabled: doc.syncEnabled, aiDraftGenerationEnabled: doc.aiDraftGenerationEnabled,
  eligibleRatings: doc.eligibleRatings, excludedReviewConditions: doc.excludedReviewConditions,
  replyTone: doc.replyTone, businessContext: doc.businessContext, consentStatus: doc.consentStatus,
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
    update: async (req, res) => {
      if (req.workspace.role !== 'business_owner') return res.status(403).json({ error: 'Workspace owner access is required.' });
      const body = req.body ?? {}; const automatic = body.reviewReplyMode === 'AUTOMATIC' || body.automaticRepliesEnabled === true;
      if (body.syncEnabled !== undefined && typeof body.syncEnabled !== 'boolean') return res.status(400).json({ error: 'syncEnabled must be boolean.' });
      if (body.aiDraftGenerationEnabled !== undefined && typeof body.aiDraftGenerationEnabled !== 'boolean') return res.status(400).json({ error: 'aiDraftGenerationEnabled must be boolean.' });
      if (body.reviewReplyMode !== undefined && !['SUGGESTIONS_ONLY', 'AUTOMATIC'].includes(body.reviewReplyMode)) return res.status(400).json({ error: 'Invalid review reply mode.' });
      const ratings = body.eligibleRatings;
      if (ratings !== undefined && (!Array.isArray(ratings) || !ratings.length || ratings.some((v) => !Number.isInteger(v) || v < 1 || v > 5))) return res.status(400).json({ error: 'Eligible ratings must contain integers from 1 to 5.' });
      if (body.businessContext !== undefined && (typeof body.businessContext !== 'string' || body.businessContext.length > 2000)) return res.status(400).json({ error: 'Business context is too long.' });
      if (body.replyTone !== undefined && !['PROFESSIONAL', 'FRIENDLY', 'WARM', 'CONCISE'].includes(body.replyTone)) return res.status(400).json({ error: 'Invalid reply tone.' });
      if (body.excludedReviewConditions !== undefined && (!Array.isArray(body.excludedReviewConditions) || body.excludedReviewConditions.some((v) => typeof v !== 'string' || v.length > 80))) return res.status(400).json({ error: 'Invalid excluded review conditions.' });
      if (automatic && body.consent !== true) return res.status(400).json({ error: 'Explicit consent is required to enable automatic replies.', code: 'consent_required' });
      const id = workspace(req); const now = new Date(); const update = { updatedBy: req.user._id };
      if (body.reviewReplyMode !== undefined) update.reviewReplyMode = body.reviewReplyMode;
      if (body.syncEnabled !== undefined) update.syncEnabled = body.syncEnabled;
      if (body.aiDraftGenerationEnabled !== undefined) update.aiDraftGenerationEnabled = body.aiDraftGenerationEnabled;
      if (ratings !== undefined) update.eligibleRatings = ratings;
      for (const key of ['excludedReviewConditions', 'replyTone', 'businessContext']) if (body[key] !== undefined) update[key] = body[key];
      update.automaticRepliesEnabled = automatic;
      if (automatic) Object.assign(update, { reviewReplyMode: 'AUTOMATIC', consentStatus: 'GRANTED', consentAcceptedBy: req.user._id, consentAcceptedAt: now, consentVersion: String(body.consentVersion || 'v1'), enabledAt: now });
      else Object.assign(update, { reviewReplyMode: 'SUGGESTIONS_ONLY', consentStatus: 'REVOKED', disabledAt: now, automaticRepliesEnabled: false });
      const settings = await WorkspaceAISettings.findOneAndUpdate({ workspace: id }, { $set: update, $setOnInsert: { workspace: id } }, { returnDocument: 'after', upsert: true, runValidators: true }).lean();
      void recordAudit({ workspace: id, actor: req.user._id, action: automatic ? 'ai.review_replies_enabled' : 'ai.review_replies_disabled', resourceType: 'workspace_ai_settings', resourceId: id, metadata: { consentVersion: automatic ? update.consentVersion : undefined } }).catch(() => {});
      return res.json({ settings: safe(settings) });
    },
    evaluate: async (req, res) => {
      if (req.workspace.role !== 'business_owner') return res.status(403).json({ error: 'Workspace owner access is required.' });
      if (!mongoose.isObjectIdOrHexString(req.body?.reviewId)) return res.status(400).json({ error: 'A valid review ID is required.' });
      const workspaceId = workspace(req); const review = await GoogleReview.findOne({ _id: req.body.reviewId, workspace: workspaceId }).lean();
      if (!review) return res.status(404).json({ error: 'Review not found.' });
      if (req.body.connectionId && String(review.googleConnection) !== String(req.body.connectionId)) return res.status(403).json({ error: 'Review connection does not match the selected connection.' });
      const link = await GoogleLocationLink.findOne({ workspace: workspaceId, googleConnection: review.googleConnection, accountResource: `accounts/${review.accountId}`, locationResource: `accounts/${review.accountId}/locations/${review.locationId}`, status: 'linked' }).select('_id').lean();
      if (!link) return res.status(403).json({ error: 'Review location is not linked to this workspace connection.' });
      const settings = await WorkspaceAISettings.findOne({ workspace: workspaceId }).lean();
      const draft = await ReviewReplyDraft.findOne({ workspace: workspaceId, accountId: review.accountId, locationId: review.locationId, reviewId: review.reviewId }).sort('-createdAt').lean();
      return res.json({ eligibility: evaluateReviewEligibility({ workspaceId, review, settings, existingDraft: draft }) });
    },
    process: async (req, res) => {
      if (req.workspace.role !== 'business_owner') return res.status(403).json({ error: 'Workspace owner access is required.' });
      if (!mongoose.isObjectIdOrHexString(req.body?.reviewId)) return res.status(400).json({ error: 'A valid review ID is required.' });
      // This owner-authorized endpoint is intentionally draft-only. The client
      // cannot opt into or override automatic publishing behavior.
      const result = await processAutomaticReviewReply({ reviewId: req.body.reviewId, workspaceId: workspace(req), userId: req.user._id, mode: 'DRY_RUN', draftOnly: true });
      return res.json({ processing: result });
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
        const draft = await ReviewReplyDraft.exists({ workspace: workspaceId, accountId: row.accountId, locationId: row.locationId, reviewId: row.reviewId });
        results.push({ _id: row._id, reviewerName: row.reviewerName, createTime: row.createTime, reply: row.reply ?? null, hasDraft: Boolean(draft) });
      }
      return res.json({ reviews: results });
    },
  };
}
