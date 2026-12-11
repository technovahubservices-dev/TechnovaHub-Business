import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  operationKey: { type: String, required: true, unique: true, index: true },
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, index: true },
  googleConnection: { type: mongoose.Schema.Types.ObjectId, ref: 'GoogleConnection', required: true },
  accountId: { type: String, required: true }, locationId: { type: String, required: true }, reviewId: { type: String, required: true },
  draft: { type: mongoose.Schema.Types.ObjectId, ref: 'ReviewReplyDraft', required: true },
  policyVersion: { type: String, required: true, default: 'v1' },
  status: { type: String, enum: ['ELIGIBILITY_CHECK', 'BLOCKED', 'READY', 'RESERVED', 'PUBLISHED', 'UNCERTAIN', 'DISABLED', 'FAILED'], required: true },
  owner: String, reservationToken: String, reservationExpiresAt: Date, attemptCount: { type: Number, default: 0 },
  errorCode: String, auditEvent: { type: mongoose.Schema.Types.ObjectId, ref: 'AuditEvent' },
  consentVersion: String, initiatedBy: String, providerStatus: Number, providerCode: String, providerMessage: String, lastAttemptAt: Date,
  completedAt: Date,
  reconciliationAttemptCount: { type: Number, default: 0 },
  lastReconciliationAt: Date,
  reconciliationLeaseUntil: Date,
  reconciliationExhaustedAt: Date,
  reconciliationReason: String,
  attemptHistory: { type: [{ attempt: Number, at: Date, status: String, code: String, providerStatus: Number, retryDecision: String }], default: [] },
  shadowOutcome: { type: String, enum: ['SHADOW_WOULD_PUBLISH', 'SHADOW_BLOCKED', 'SHADOW_DISABLED', 'SHADOW_DUPLICATE', 'SHADOW_FAILED'] },
  shadowMode: { type: Boolean, default: false },
}, { timestamps: true });
schema.index({ workspace: 1, accountId: 1, locationId: 1, reviewId: 1, draft: 1, policyVersion: 1 }, { unique: true });
schema.index({ status: 1, reconciliationLeaseUntil: 1, updatedAt: 1 });
export default mongoose.model('AutomaticReviewPublishingOperation', schema);
