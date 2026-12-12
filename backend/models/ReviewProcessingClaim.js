import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  operationKey: { type: String, required: true, unique: true, index: true },
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, index: true },
  // Optional for legacy claims; new claims always carry the connection that
  // owns the review so parallel Google connections cannot collide.
  googleConnection: { type: mongoose.Schema.Types.ObjectId, ref: 'GoogleConnection', index: true },
  accountId: { type: String, required: true },
  locationId: { type: String, required: true },
  reviewId: { type: String, required: true },
  operationVersion: { type: String, required: true, default: 'v1' },
  owner: { type: String, required: true },
  token: { type: String, required: true },
  status: { type: String, enum: ['PROCESSING', 'GENERATED', 'SKIPPED', 'FAILED', 'RECOVERABLE'], required: true, default: 'PROCESSING' },
  attemptCount: { type: Number, default: 1 },
  claimedAt: { type: Date, required: true },
  claimExpiresAt: { type: Date, required: true, index: true },
  completedAt: Date,
  lastErrorCode: String,
  nextRetryAt: Date,
  draft: { type: mongoose.Schema.Types.ObjectId, ref: 'ReviewReplyDraft' },
}, { timestamps: true, autoIndex: false });

export const REVIEW_PROCESSING_CLAIM_IDENTITY_INDEX = 'workspace_1_googleConnection_1_accountId_1_locationId_1_reviewId_1_operationVersion_1';
schema.index(
  { workspace: 1, googleConnection: 1, accountId: 1, locationId: 1, reviewId: 1, operationVersion: 1 },
  { unique: true, name: REVIEW_PROCESSING_CLAIM_IDENTITY_INDEX },
);

export default mongoose.model('ReviewProcessingClaim', schema);
