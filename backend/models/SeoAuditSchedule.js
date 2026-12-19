import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, index: true },
  locationId: { type: String, default: null },
  url: { type: String, required: true, maxlength: 2048 },
  frequency: { type: String, enum: ['WEEKLY', 'MONTHLY'], required: true },
  timezone: { type: String, required: true, maxlength: 100 },
  limits: { type: mongoose.Schema.Types.Mixed, default: null },
  enabled: { type: Boolean, default: true, index: true },
  nextRunAt: { type: Date, required: true, index: true },
  lastRunAt: Date,
  lastAuditId: { type: mongoose.Schema.Types.ObjectId, ref: 'SeoAudit', default: null },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true });

schema.index({ workspace: 1, enabled: 1, nextRunAt: 1 });
schema.index({ workspace: 1, url: 1, locationId: 1, enabled: 1 });

export default mongoose.model('SeoAuditSchedule', schema);

