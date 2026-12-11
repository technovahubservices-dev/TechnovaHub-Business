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
}, { timestamps: true });

schema.index({ workspace: 1, accountId: 1, locationId: 1, reviewId: 1, operationVersion: 1 }, { unique: true });

export default mongoose.model('ReviewProcessingClaim', schema);
