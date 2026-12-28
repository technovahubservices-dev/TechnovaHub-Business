import mongoose from 'mongoose';
const schema = new mongoose.Schema({
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, index: true },
  googleConnection: { type: mongoose.Schema.Types.ObjectId, ref: 'GoogleConnection', required: true }, accountId: { type: String, required: true }, locationId: { type: String, required: true },
  draft: { type: mongoose.Schema.Types.ObjectId, ref: 'ContentDraft', required: true }, operationType: { type: String, enum: ['CREATE', 'MANUAL_CREATE'], default: 'CREATE' },
  oneTimeSchedule: { type: mongoose.Schema.Types.ObjectId, ref: 'GooglePostOneTimeSchedule' },
  idempotencyKey: { type: String, required: true, unique: true }, scheduledAt: Date, publishedAt: Date, attemptCount: { type: Number, default: 0 },
  mediaAsset: { type: mongoose.Schema.Types.ObjectId, ref: 'GoogleDriveMedia' }, instagramPublication: { type: mongoose.Schema.Types.ObjectId, ref: 'InstagramPublication' }, status: { type: String, enum: ['SCHEDULED','QUEUED','PUBLISHING','PUBLISHED','FAILED','UNCERTAIN','RECONCILIATION_PENDING','BLOCKED'], default: 'SCHEDULED', index: true }, version: { type: Number, default: 1 }, queueJobId: String, googlePostId: String, providerStatus: Number, providerResponse: mongoose.Schema.Types.Mixed, failureClassification: String, errorReason: String, nextRetryAt: Date, reconciliationStatus: String,
}, { timestamps: true });
schema.index({ workspace: 1, draft: 1 }, { unique: true });
export default mongoose.model('GooglePostPublicationOperation', schema);
