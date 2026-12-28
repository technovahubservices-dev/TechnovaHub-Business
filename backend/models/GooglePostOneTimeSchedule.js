import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, index: true },
  googleConnection: { type: mongoose.Schema.Types.ObjectId, ref: 'GoogleConnection', required: true },
  accountId: { type: String, required: true },
  locationId: { type: String, required: true },
  publicationAt: { type: Date, required: true, index: true },
  generationAt: { type: Date, required: true },
  timezone: { type: String, required: true },
  category: { type: String, enum: ['STANDARD', 'EVENT', 'OFFER'], default: 'STANDARD' },
  instructions: { type: String, maxlength: 1000 },
  mediaAsset: { type: mongoose.Schema.Types.ObjectId, ref: 'GoogleDriveMedia' },
  status: { type: String, enum: ['SCHEDULED', 'GENERATING', 'DRAFT_READY', 'QUEUED', 'PUBLISHED', 'FAILED', 'CANCELLED'], default: 'SCHEDULED', index: true },
  draft: { type: mongoose.Schema.Types.ObjectId, ref: 'ContentDraft' },
  operation: { type: mongoose.Schema.Types.ObjectId, ref: 'GooglePostPublicationOperation' },
  googlePostId: { type: String },
  generationJobId: { type: String },
  version: { type: Number, default: 1 },
  idempotencyKey: { type: String, required: true, unique: true },
  errorReason: String,
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true });

schema.index({ workspace: 1, publicationAt: 1 });
schema.index({ status: 1, generationAt: 1 });

export default mongoose.model('GooglePostOneTimeSchedule', schema);
