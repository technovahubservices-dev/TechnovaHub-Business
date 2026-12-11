import ReviewReplyDraft from '../models/ReviewReplyDraft.js';
import AutomaticReviewPublishingOperation from '../models/AutomaticReviewPublishingOperation.js';
import ReviewProcessingClaim from '../models/ReviewProcessingClaim.js';

const protectedStatuses = ['READY', 'RESERVED', 'PUBLISHED', 'UNCERTAIN'];
const scopeFilter = ({ workspace, connectionId, accountId, locationId }) => ({ workspace, googleConnection: connectionId, accountId, locationId, status: 'GENERATED' });

async function eligibleFilter(scope) {
  const [operations, claims] = await Promise.all([
    AutomaticReviewPublishingOperation.find({ workspace: scope.workspace, googleConnection: scope.connectionId, accountId: scope.accountId, locationId: scope.locationId, status: { $in: protectedStatuses } }).select('draft').lean(),
    ReviewProcessingClaim.find({ workspace: scope.workspace, googleConnection: scope.connectionId, accountId: scope.accountId, locationId: scope.locationId, status: 'PROCESSING', claimExpiresAt: { $gt: new Date() } }).select('draft').lean(),
  ]);
  return { ...scopeFilter(scope), _id: { $nin: [...operations, ...claims].map(({ draft }) => draft).filter(Boolean) } };
}

export async function previewGeneratedDraftReset(scope) {
  const filter = await eligibleFilter(scope);
  const drafts = await ReviewReplyDraft.find(filter).select('_id reviewId reviewerName createdAt updatedAt').sort('createdAt').lean();
  return { count: drafts.length, drafts };
}

export async function executeGeneratedDraftReset(scope, { confirmed, expectedCount }) {
  if (confirmed !== true || !Number.isInteger(expectedCount) || expectedCount < 0) {
    return { executed: false, code: 'confirmation_required' };
  }
  const filter = await eligibleFilter(scope);
  const currentCount = await ReviewReplyDraft.countDocuments(filter);
  if (currentCount !== expectedCount) return { executed: false, code: 'preview_changed', count: currentCount };
  const result = await ReviewReplyDraft.deleteMany(filter);
  return { executed: true, deletedCount: result.deletedCount ?? 0 };
}
