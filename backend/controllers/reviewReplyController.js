import mongoose from 'mongoose';
import GoogleReview from '../models/GoogleReview.js';
import ReviewReplyDraft from '../models/ReviewReplyDraft.js';
import { processAutomaticReviewReply } from '../services/automaticReviewReplyService.js';
import { enqueueReviewDraftBackfill, isBackfillCandidate, linkedReviewLocation, loadReviewDraftState, reviewDraftBackfillState } from '../services/reviewReplyBackfillService.js';

const workspace = (req) => req.workspace.workspace._id;
const owner = (req) => req.workspace.role === 'business_owner';
const validPart = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);

async function getLocationScope(req, res, input) {
  const { accountId, locationId, connectionId } = input ?? {};
  if (!validPart(accountId) || !validPart(locationId) || typeof connectionId !== 'string' || !mongoose.isObjectIdOrHexString(connectionId)) {
    res.status(400).json({ error: 'Choose a valid Google account, location, and connection.' });
    return null;
  }
  const scope = { workspace: workspace(req), accountId, locationId, connectionId };
  if (!await linkedReviewLocation(scope)) {
    res.status(409).json({ error: 'This location is not linked to the selected workspace connection.', code: 'location_not_linked' });
    return null;
  }
  return scope;
}

export function createReviewReplyController() {
  return {
    list: async (req, res) => res.json({ drafts: await ReviewReplyDraft.find({ workspace: workspace(req) }).sort('-createdAt').lean() }),
    locationState: async (req, res) => {
      const scope = await getLocationScope(req, res, req.query);
      if (!scope) return;
      const { drafts, undrafted, enabled } = await loadReviewDraftState(scope);
      const backfill = await reviewDraftBackfillState(scope).catch(() => null);
      const generation = undrafted.map(({ review, ...state }) => ({ reviewId: review.reviewId, ...state }));
      return res.json({ drafts, generation, canBackfill: enabled && generation.some(isBackfillCandidate), backfill });
    },
    backfill: async (req, res) => {
      if (!owner(req)) return res.status(403).json({ error: 'Workspace owner access is required.' });
      const scope = await getLocationScope(req, res, req.body);
      if (!scope) return;
      const job = await enqueueReviewDraftBackfill({ ...scope, workspace: String(scope.workspace), userId: String(req.user._id) }).catch((error) => {
        console.error('Review draft backfill enqueue failed', { code: error?.code ?? 'queue_unavailable' });
        return null;
      });
      if (!job) return res.status(503).json({ error: 'The background draft queue is unavailable.' });
      return res.status(202).json({ backfill: 'waiting' });
    },
    generate: async (req, res) => {
      const scope = await getLocationScope(req, res, req.body);
      if (!scope) return;
      const { reviewId } = req.body;
      if (typeof reviewId !== 'string' || !reviewId.trim() || reviewId.length > 512) return res.status(400).json({ error: 'A valid review ID is required.' });
      const { workspace: workspaceId, accountId, locationId, connectionId } = scope;
      const review = await GoogleReview.findOne({ workspace: workspaceId, accountId, locationId, reviewId, googleConnection: connectionId }).select('_id').lean();
      if (!review) return res.status(404).json({ error: 'Sync this location to make the review available for AI drafting.', code: 'review_not_synced' });
      const processing = await processAutomaticReviewReply({ reviewId: review._id, workspaceId, userId: req.user._id, connectionId, draftOnly: true });
      const draft = processing.draftId ? await ReviewReplyDraft.findOne({ workspace: workspaceId, _id: processing.draftId }).lean() : null;
      if (draft) return res.status(processing.status === 'GENERATED' ? 201 : 200).json({ draft, processing });
      if (processing.status === 'GENERATION_FAILED') {
        const status = processing.reasonCode === 'gemini_rate_limited' ? 429 : 502;
        if (processing.nextRetryAt) res.set('Retry-After', String(Math.max(1, Math.ceil((processing.nextRetryAt - Date.now()) / 1000))));
        return res.status(status).json({ error: 'AI reply generation failed.', code: processing.reasonCode, processing });
      }
      return res.status(processing.status === 'SKIPPED_DUPLICATE' ? 202 : 409).json({ processing });
    },
    update: async (req, res) => {
      const draft = await ReviewReplyDraft.findOneAndUpdate(
        { _id: req.params.id, workspace: workspace(req), status: { $in: ['GENERATED', 'PENDING'] } },
        { editedReply: req.body.reply, status: 'GENERATED' }, { returnDocument: 'after' },
      ).lean();
      return draft ? res.json({ draft }) : res.status(404).json({ error: 'Reply draft not found.' });
    },
    approve: async (req, res) => {
      if (!owner(req)) return res.status(403).json({ error: 'Workspace owner approval is required.' });
      const draft = await ReviewReplyDraft.findOneAndUpdate(
        { _id: req.params.id, workspace: workspace(req), status: 'GENERATED' },
        { status: 'APPROVED', approvedBy: req.user._id, approvedAt: new Date() }, { returnDocument: 'after' },
      ).lean();
      return draft ? res.json({ draft }) : res.status(409).json({ error: 'Only generated drafts can be approved.' });
    },
    reject: async (req, res) => {
      const draft = await ReviewReplyDraft.findOneAndUpdate(
        { _id: req.params.id, workspace: workspace(req), status: { $in: ['GENERATED', 'PENDING'] } },
        { status: 'REJECTED' }, { returnDocument: 'after' },
      ).lean();
      return draft ? res.json({ draft }) : res.status(404).json({ error: 'Reply draft not found.' });
    },
  };
}
