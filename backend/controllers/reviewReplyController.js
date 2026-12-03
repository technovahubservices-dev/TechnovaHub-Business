import mongoose from 'mongoose';
import ReviewReplyDraft from '../models/ReviewReplyDraft.js';
import AutomaticReviewReplyProcessing from '../models/AutomaticReviewReplyProcessing.js';
import { enqueueReviewDraftBackfill, isBackfillCandidate, linkedReviewLocation, loadReviewDraftState, reviewDraftBackfillState } from '../services/reviewReplyBackfillService.js';
import { executeGeneratedDraftReset, previewGeneratedDraftReset } from '../services/reviewDraftResetService.js';

const workspace = (req) => req.workspace.workspace._id;
const owner = (req) => req.workspace.role === 'business_owner';
const validPart = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const pending = (job) => ['waiting', 'active', 'delayed', 'prioritized', 'paused'].includes(job?.state);

async function queueDrafts(res, scope) {
  try {
    const job = await enqueueReviewDraftBackfill({ ...scope, workspace: String(scope.workspace) });
    if (job?.id) {
      const state = await job.getState().catch(() => 'waiting');
      return res.status(202).json({ jobId: job.id, backfill: state });
    }
  } catch (error) {
    console.error('Review draft enqueue failed', { code: error?.code ?? 'queue_unavailable' });
  }
  return res.status(503).json({ error: 'The background draft queue is unavailable.' });
}

async function getLocationScope(req, res, input) {
  const { accountId, locationId, connectionId } = input ?? {};
  if (!validPart(accountId) || !validPart(locationId) || typeof connectionId !== 'string' || !mongoose.isObjectIdOrHexString(connectionId)) {
    res.status(400).json({ error: 'Choose a valid Google account, location, and connection.' });
    return null;
  }
  const scope = { workspace: workspace(req), accountId, locationId, connectionId: connectionId.toLowerCase() };
  if (!await linkedReviewLocation(scope)) {
    res.status(409).json({ error: 'This location is not linked to the selected workspace connection.', code: 'location_not_linked' });
    return null;
  }
  return scope;
}

export function createReviewReplyController() {
  return {
    list: async (req, res) => {
      const drafts = await ReviewReplyDraft.find({ workspace: workspace(req) }).sort('-createdAt').lean();
      const processing = await AutomaticReviewReplyProcessing.find({ workspace: workspace(req), draft: { $in: drafts.map((draft) => draft._id) } }).sort('-updatedAt').lean();
      const latest = new Map(processing.map((item) => [String(item.draft), item]));
      return res.json({ drafts: drafts.map((draft) => ({ ...draft, publishingStatus: latest.get(String(draft._id))?.status, publishingReasonCode: latest.get(String(draft._id))?.reasonCode })) });
    },
    locationState: async (req, res) => {
      const scope = await getLocationScope(req, res, req.query);
      if (!scope) return;
      const { drafts, undrafted, enabled } = await loadReviewDraftState(scope);
      const visible = new Set(typeof req.query.reviewIds === 'string' ? req.query.reviewIds.split(',').slice(0, 50) : []);
      const statusFor = (target) => reviewDraftBackfillState(target).catch(() => null);
      const [backfill, automaticBackfill, selectedJobs] = await Promise.all([
        statusFor(scope), statusFor({ ...scope, automatic: true }),
        Promise.all(undrafted.filter(({ review }) => visible.has(review.reviewId)).map(async ({ review }) =>
          [review.reviewId, await statusFor({ ...scope, reviewId: review.reviewId })])),
      ]);
      const byReview = new Map(selectedJobs);
      const generation = undrafted.map(({ review, ...state }) => {
        const individual = byReview.get(review.reviewId);
        const active = [individual, backfill, automaticBackfill].find(pending);
        if (active && isBackfillCandidate(state) && state.status !== 'COOLDOWN' && (pending(individual) || state.status === 'MISSING')) {
          state = active.state === 'delayed' && active.progress?.status === 'WAITING' && active.progress.reasonCode !== 'gemini_busy'
            ? { status: 'COOLDOWN', reasonCode: active.progress.reasonCode, nextRetryAt: active.progress.nextRetryAt }
            : { status: 'QUEUED' };
        }
        if (individual?.state === 'failed' && state.status === 'MISSING') state = { status: 'GENERATION_FAILED', reasonCode: individual.reasonCode };
        return { reviewId: review.reviewId, ...state };
      });
      return res.json({ drafts, generation, canBackfill: enabled && undrafted.some(isBackfillCandidate), backfill, automaticBackfill });
    },
    backfill: async (req, res) => {
      if (!owner(req)) return res.status(403).json({ error: 'Workspace owner access is required.' });
      const scope = await getLocationScope(req, res, req.body);
      if (!scope) return;
      return queueDrafts(res, scope);
    },
    generate: async (req, res) => {
      const scope = await getLocationScope(req, res, req.body);
      if (!scope) return;
      const { reviewId } = req.body;
      if (typeof reviewId !== 'string' || !reviewId.trim() || reviewId.length > 512) return res.status(400).json({ error: 'A valid review ID is required.' });
      const { drafts, undrafted } = await loadReviewDraftState(scope);
      const draft = drafts.find((item) => item.reviewId === reviewId);
      if (draft) return res.json({ draft });
      const state = undrafted.find((item) => item.review.reviewId === reviewId);
      if (!state) return res.status(404).json({ error: 'Sync this location to make the review available for AI drafting.', code: 'review_not_synced' });
      if (state.status === 'INELIGIBLE') return res.status(409).json({ error: 'This review cannot be drafted.', processing: { reasonCode: state.reasonCode } });
      return queueDrafts(res, { ...scope, reviewId });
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
    resetPreview: async (req, res) => {
      if (!owner(req)) return res.status(403).json({ error: 'Workspace owner access is required.' });
      const scope = await getLocationScope(req, res, req.query);
      if (!scope) return;
      const preview = await previewGeneratedDraftReset(scope);
      return res.json({ confirmationRequired: true, ...preview });
    },
    resetGenerated: async (req, res) => {
      if (!owner(req)) return res.status(403).json({ error: 'Workspace owner access is required.' });
      const scope = await getLocationScope(req, res, req.body);
      if (!scope) return;
      const result = await executeGeneratedDraftReset(scope, req.body);
      if (!result.executed) return res.status(result.code === 'confirmation_required' ? 400 : 409).json({ error: result.code === 'preview_changed' ? 'The eligible draft count changed. Preview again before confirming.' : 'A preview confirmation is required.', code: result.code, count: result.count });
      return res.json(result);
    },
  };
}
