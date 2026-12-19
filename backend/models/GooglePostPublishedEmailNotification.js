import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, index: true },
  eventKey: { type: String, required: true, trim: true, maxlength: 300 },
  publicationOperation: { type: mongoose.Schema.Types.ObjectId, ref: 'GooglePostPublicationOperation' },
  googleConnection: { type: mongoose.Schema.Types.ObjectId, ref: 'GoogleConnection' },
  accountId: { type: String, trim: true },
  locationId: { type: String, trim: true },
  googlePostId: { type: String, trim: true },
  recipientEmail: { type: String, trim: true, lowercase: true, maxlength: 254 },
  status: { type: String, enum: ['PENDING', 'SENDING', 'SENT', 'FAILED', 'SKIPPED_DISABLED', 'SKIPPED_RECIPIENT_MISSING'], default: 'PENDING', required: true, index: true },
  attemptCount: { type: Number, default: 0 },
  publishedAt: Date,
  timezone: { type: String, maxlength: 100 },
  lastAttemptAt: Date,
  deliveryLeaseUntil: Date,
  sentAt: Date,
  failedAt: Date,
  failureReason: { type: String, trim: true, maxlength: 500 },
  resendMessageId: { type: String, trim: true, maxlength: 200 },
}, { timestamps: true });

schema.index({ workspace: 1, eventKey: 1 }, { unique: true });
schema.index({ workspace: 1, status: 1, updatedAt: -1 });

export default mongoose.model('GooglePostPublishedEmailNotification', schema);
