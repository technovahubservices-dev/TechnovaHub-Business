import mongoose from 'mongoose';
import { GOOGLE_DRIVE_MEDIA_GENERATION_INDEX } from './googleDriveMediaIndexes.js';

const schema = new mongoose.Schema({
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, index: true },
  googleConnection: { type: mongoose.Schema.Types.ObjectId, ref: 'GoogleConnection', required: true, index: true },
  folderId: { type: String, required: true },
  driveFileId: { type: String, required: true, unique: true },
  filename: { type: String, required: true, maxlength: 255 },
  mimeType: { type: String, required: true, enum: ['image/jpeg', 'image/png', 'image/webp'] },
  batchId: { type: String, required: true, index: true },
  source: { type: String, enum: ['GMBOT', 'MANUAL_UPLOAD', 'AI_GENERATED'], default: 'GMBOT', index: true },
  generationKey: { type: String, trim: true, maxlength: 255 },
  generationMetadata: mongoose.Schema.Types.Mixed,
  status: { type: String, enum: ['PENDING_REVIEW', 'AVAILABLE', 'RESERVED', 'CONSUMED', 'DELETION_FAILED', 'REJECTED'], default: 'AVAILABLE', index: true },
  reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  reviewedAt: Date,
  rejectionReason: { type: String, maxlength: 500 },
  publicationId: { type: mongoose.Schema.Types.ObjectId, ref: 'GooglePostPublicationOperation' },
  reservationToken: String,
  reservedAt: Date,
  publishedAt: Date,
  deletedAt: Date,
  deletionError: String,
  uploadedAt: { type: Date, default: Date.now },
}, { timestamps: true });

schema.index({ workspace: 1, status: 1, uploadedAt: 1 });
schema.index({ workspace: 1, batchId: 1, driveFileId: 1 }, { unique: true });
schema.index(GOOGLE_DRIVE_MEDIA_GENERATION_INDEX.key, {
  name: GOOGLE_DRIVE_MEDIA_GENERATION_INDEX.name,
  unique: GOOGLE_DRIVE_MEDIA_GENERATION_INDEX.unique,
  partialFilterExpression: GOOGLE_DRIVE_MEDIA_GENERATION_INDEX.partialFilterExpression,
});

export default mongoose.model('GoogleDriveMedia', schema);
