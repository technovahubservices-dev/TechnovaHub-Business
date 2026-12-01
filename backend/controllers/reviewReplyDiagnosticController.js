import mongoose from 'mongoose';
import ReviewReplyDraft from '../models/ReviewReplyDraft.js';
import AutomaticReviewPublishingOperation from '../models/AutomaticReviewPublishingOperation.js';
import AutomaticReviewReplyProcessing from '../models/AutomaticReviewReplyProcessing.js';

const WORKSPACE_ID = '6b08339d82323a1511891929';
const DRAFT_ID = '6b0d232280dae0093a6bb1af';
const REVIEW_ID = 'AbFvOqlE8fTnTL51wrBBvJpdQUkqZXCz-K20jX5Xi1mS563iwSzUdjRgmNQt7GQqjJhn632vPW0upA';

export function createReviewReplyDiagnosticController() {
  return {
    automaticState: async (req, res) => {
      if (req.workspace.role !== 'business_owner' || String(req.workspace._id) !== WORKSPACE_ID) {
        return res.status(403).json({ error: 'Workspace owner access is required.' });
      }
      if (!mongoose.isObjectIdOrHexString(WORKSPACE_ID) || !mongoose.isObjectIdOrHexString(DRAFT_ID)) {
        return res.status(500).json({ error: 'Diagnostic configuration is invalid.' });
      }
      const draft = await ReviewReplyDraft.findOne({ _id: DRAFT_ID, workspace: WORKSPACE_ID, reviewId: REVIEW_ID }).select({
        _id: 1, workspace: 1, googleConnection: 1, accountId: 1, locationId: 1, reviewId: 1,
        status: 1, createdBy: 1, approvedBy: 1, approvedAt: 1, publishingBy: 1,
        publishingStartedAt: 1, publishedAt: 1, failureCode: 1, createdAt: 1, updatedAt: 1,
      }).lean();
      if (!draft) return res.status(404).json({ error: 'Diagnostic draft not found.' });

      const [operations, processingHistory] = await Promise.all([
        AutomaticReviewPublishingOperation.find({
          workspace: WORKSPACE_ID, reviewId: REVIEW_ID, draft: draft._id,
          accountId: draft.accountId, locationId: draft.locationId,
        }).select({
          _id: 1, workspace: 1, googleConnection: 1, accountId: 1, locationId: 1,
          reviewId: 1, draft: 1, operationKey: 1, policyVersion: 1, status: 1,
          attemptCount: 1, errorCode: 1, reservationExpiresAt: 1, completedAt: 1,
          createdAt: 1, updatedAt: 1,
        }).sort({ createdAt: -1 }).lean(),
        AutomaticReviewReplyProcessing.find({
          workspace: WORKSPACE_ID, accountId: draft.accountId,
          locationId: draft.locationId, reviewId: REVIEW_ID,
        }).select({
          _id: 1, workspace: 1, accountId: 1, locationId: 1, reviewId: 1,
          mode: 1, status: 1, reasonCode: 1, draft: 1, createdAt: 1, updatedAt: 1,
        }).sort({ createdAt: -1 }).lean(),
      ]);
      return res.json({ workspaceId: WORKSPACE_ID, reviewId: REVIEW_ID, draft, operations, processingHistory });
    },
  };
}
