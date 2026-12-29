import mongoose from 'mongoose';

const providerState = { type: String, enum: ['NOT_STARTED', 'IN_PROGRESS', 'COMPLETED', 'UNCERTAIN', 'FAILED'], default: 'NOT_STARTED' };

const schema = new mongoose.Schema({
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true },
  weekKey: { type: String, required: true, maxlength: 16 },
  generationSlotKey: { type: String, required: true, maxlength: 128 },
  topic: { type: String, maxlength: 180 },
  textState: providerState,
  imageState: providerState,
  textAttempts: { type: Number, default: 0 },
  imageAttempts: { type: Number, default: 0 },
  textStartedAt: Date,
  imageStartedAt: Date,
  textCompletedAt: Date,
  imageCompletedAt: Date,
  textLeaseUntil: Date,
  imageLeaseUntil: Date,
  geminiResponse: mongoose.Schema.Types.Mixed,
  media: { type: mongoose.Schema.Types.ObjectId, ref: 'GoogleDriveMedia' },
  providerRequestIds: mongoose.Schema.Types.Mixed,
  providerUsage: mongoose.Schema.Types.Mixed,
  providerCost: mongoose.Schema.Types.Mixed,
  lastError: { type: String, maxlength: 500 },
}, { timestamps: true });

schema.index({ workspace: 1, weekKey: 1 }, { unique: true });
schema.index({ workspace: 1, generationSlotKey: 1 }, { unique: true });

export default mongoose.model('GooglePostWeeklyGeneration', schema);
