import mongoose from 'mongoose';
const schema = new mongoose.Schema({
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true, index: true },
  actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  action: { type: String, required: true, maxlength: 120 },
  resourceType: { type: String, maxlength: 80 },
  resourceId: { type: String, maxlength: 300 },
  metadata: { type: mongoose.Schema.Types.Mixed },
}, { timestamps: true });
schema.index({ workspace: 1, createdAt: -1 });
export default mongoose.model('AuditEvent', schema);
