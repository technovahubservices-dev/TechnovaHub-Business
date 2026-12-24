import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  clientId: { type: String, required: true, unique: true, index: true },
  name: { type: String, required: true, maxlength: 120 },
  redirectUris: { type: [String], required: true, default: [] },
  allowedScopes: { type: [String], required: true, default: [] },
  active: { type: Boolean, default: true, index: true },
}, { timestamps: true });

export default mongoose.model('OAuthClient', schema);
