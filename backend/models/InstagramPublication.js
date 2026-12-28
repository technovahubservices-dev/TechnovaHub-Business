import mongoose from 'mongoose';

const errorSchema = new mongoose.Schema({
  code: String,
  message: String,
  providerCode: String,
  httpStatus: Number,
  retryable: Boolean,
}, { _id: false });

const schema = new mongoose.Schema({
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, index: true },
  instagramConnection: { type: mongoose.Schema.Types.ObjectId, ref: 'InstagramConnection', required: true, index: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  caption: { type: String, default: '', maxlength: 2200 },
  mediaAsset: { type: mongoose.Schema.Types.ObjectId, ref: 'MediaAsset' },
  mediaProvider: { type: String, enum: ['GOOGLE_DRIVE', 'EXTERNAL_URL'], default: 'EXTERNAL_URL' },
  googleConnection: { type: mongoose.Schema.Types.ObjectId, ref: 'GoogleConnection', index: true },
  googlePostOperation: { type: mongoose.Schema.Types.ObjectId, ref: 'GooglePostPublicationOperation', index: true },
  driveFileId: String,
  mediaUrl: { type: String, required: true, maxlength: 2048 },
  providerContainerId: String,
  instagramMediaId: String,
  status: { type: String, enum: ['DRAFT', 'SCHEDULED', 'PROCESSING', 'PUBLISHED', 'FAILED', 'CANCELLED'], default: 'DRAFT', index: true },
  scheduledAt: { type: Date, required: true, index: true },
  publishedAt: Date,
  idempotencyKey: { type: String, required: true },
  attemptCount: { type: Number, default: 0 },
  lastAttemptAt: Date,
  error: errorSchema,
  queueJobId: String,
  leaseId: String,
  leaseExpiresAt: Date,
  heartbeatAt: Date,
}, { timestamps: true });

schema.index({ workspace: 1, idempotencyKey: 1 }, { unique: true });
schema.index({ status: 1, leaseExpiresAt: 1 });
schema.index({ workspace: 1, createdAt: -1 });

export default mongoose.model('InstagramPublication', schema);
