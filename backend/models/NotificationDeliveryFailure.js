import mongoose from 'mongoose';
const schema = new mongoose.Schema({
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, index: true },
  recipient: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  type: { type: String, required: true },
  relatedResourceType: String,
  relatedResourceId: String,
  errorCode: { type: String, maxlength: 120 },
  attempts: { type: Number, default: 1 },
  lastAttemptAt: { type: Date, default: Date.now },
  resolvedAt: Date,
}, { timestamps: true });
schema.index({ workspace: 1, resolvedAt: 1, lastAttemptAt: -1 });
schema.index({ workspace: 1, recipient: 1, type: 1, relatedResourceType: 1, relatedResourceId: 1 }, { unique: true, sparse: true });
export default mongoose.model('NotificationDeliveryFailure', schema);
