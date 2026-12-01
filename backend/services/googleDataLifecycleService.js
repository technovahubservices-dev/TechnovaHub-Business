import mongoose from 'mongoose';
import GoogleReview from '../models/GoogleReview.js';
import ReviewReplyDraft from '../models/ReviewReplyDraft.js';
import AutomaticReviewReplyProcessing from '../models/AutomaticReviewReplyProcessing.js';
import ReviewProcessingClaim from '../models/ReviewProcessingClaim.js';
import ReviewSyncHistory from '../models/ReviewSyncHistory.js';
import AutomaticReviewPublishingOperation from '../models/AutomaticReviewPublishingOperation.js';
import Notification from '../models/Notification.js';

export function configuredRetentionDays(env = process.env) {
  const value = Number(env.GOOGLE_REVIEW_RETENTION_DAYS);
  return Number.isInteger(value) && value > 0 ? value : null;
}

export function retentionExecutionEnabled(env = process.env) {
  return env.GOOGLE_REVIEW_RETENTION_EXECUTION_ENABLED === 'true';
}

export function retentionCutoff(env = process.env, now = new Date()) {
  const days = configuredRetentionDays(env);
  if (!days) return null;
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
}

const scoped = (workspace, cutoff) => ({ workspace, updatedAt: { $lt: cutoff } });

export async function reviewDataRetentionReport({ workspaceId, env = process.env, now = new Date() }) {
  if (!mongoose.isObjectIdOrHexString(workspaceId)) throw new Error('Invalid workspace ID.');
  const cutoff = retentionCutoff(env, now);
  if (!cutoff) return { enabled: false, reasonCode: 'retention_policy_unconfigured', workspace: String(workspaceId), candidates: {} };
  const [reviews, drafts, processing, claims, history, operations, notifications] = await Promise.all([
    GoogleReview.countDocuments(scoped(workspaceId, cutoff)),
    ReviewReplyDraft.countDocuments(scoped(workspaceId, cutoff)),
    AutomaticReviewReplyProcessing.countDocuments(scoped(workspaceId, cutoff)),
    ReviewProcessingClaim.countDocuments({ ...scoped(workspaceId, cutoff), status: { $nin: ['PROCESSING'] } }),
    ReviewSyncHistory.countDocuments(scoped(workspaceId, cutoff)),
    AutomaticReviewPublishingOperation.countDocuments({ ...scoped(workspaceId, cutoff), status: { $nin: ['RESERVED', 'UNCERTAIN'] } }),
    Notification.countDocuments(scoped(workspaceId, cutoff)),
  ]);
  return { enabled: true, dryRun: true, workspace: String(workspaceId), cutoff, candidates: { reviews, drafts, processing, claims, history, operations, notifications } };
}

export async function purgeExpiredReviewData({ workspaceId, env = process.env, now = new Date(), dryRun = true }) {
  const report = await reviewDataRetentionReport({ workspaceId, env, now });
  if (!report.enabled || dryRun || !retentionExecutionEnabled(env)) return { ...report, dryRun: true, reasonCode: report.enabled ? 'execution_disabled' : report.reasonCode };
  const cutoff = report.cutoff;
  const result = {};
  result.reviews = (await GoogleReview.deleteMany(scoped(workspaceId, cutoff))).deletedCount ?? 0;
  result.drafts = (await ReviewReplyDraft.deleteMany(scoped(workspaceId, cutoff))).deletedCount ?? 0;
  result.processing = (await AutomaticReviewReplyProcessing.deleteMany(scoped(workspaceId, cutoff))).deletedCount ?? 0;
  result.claims = (await ReviewProcessingClaim.deleteMany({ ...scoped(workspaceId, cutoff), status: { $nin: ['PROCESSING'] } })).deletedCount ?? 0;
  result.history = (await ReviewSyncHistory.deleteMany(scoped(workspaceId, cutoff))).deletedCount ?? 0;
  result.operations = (await AutomaticReviewPublishingOperation.deleteMany({ ...scoped(workspaceId, cutoff), status: { $nin: ['RESERVED', 'UNCERTAIN'] } })).deletedCount ?? 0;
  result.notifications = (await Notification.deleteMany(scoped(workspaceId, cutoff))).deletedCount ?? 0;
  return { ...report, dryRun: false, deleted: result };
}
