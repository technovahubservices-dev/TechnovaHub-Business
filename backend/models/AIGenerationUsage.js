import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  workspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', required: true },
  day: { type: String, required: true },
  kind: { type: String, enum: ['TEXT', 'IMAGE'], required: true },
  count: { type: Number, default: 0, min: 0 },
}, { timestamps: true });

schema.index({ workspace: 1, day: 1, kind: 1 }, { unique: true });

export default mongoose.model('AIGenerationUsage', schema);
