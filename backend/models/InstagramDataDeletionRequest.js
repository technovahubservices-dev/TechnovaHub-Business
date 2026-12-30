import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  requestHash: { type: String, required: true, unique: true, index: true },
  confirmationCode: { type: String, required: true, unique: true, index: true },
  status: { type: String, enum: ['COMPLETED', 'FAILED'], default: 'COMPLETED', required: true },
  affectedConnections: { type: Number, default: 0 },
  requestedAt: { type: Date, default: Date.now },
  completedAt: Date,
}, { timestamps: true });

schema.index({ createdAt: 1 });

export default mongoose.model('InstagramDataDeletionRequest', schema);
