import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';

export const USER_ROLES = Object.freeze({
  SUPER_ADMIN: 'super_admin',
  BUSINESS_OWNER: 'business_owner',
  TEAM_MEMBER: 'team_member',
  ADMINISTRATOR: 'administrator',
  MANAGER: 'manager',
  STAFF: 'staff',
});
export const PASSWORD_ROUNDS = 12;
export const MAX_USER_NAME_LENGTH = 100;

export function normalizeEmail(email) {
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

export function isValidEmail(email) {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function isValidPassword(password) {
  return typeof password === 'string' && !bcrypt.truncates(password) && [...password].length >= 12;
}

function removePassword(_doc, values) {
  delete values.password;
  return values;
}

const userSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: MAX_USER_NAME_LENGTH },
  email: { type: String, required: true, set: normalizeEmail, validate: isValidEmail, unique: true },
  password: { type: String, required: true, select: false, validate: isValidPassword },
  role: { type: String, required: true, enum: Object.values(USER_ROLES), default: USER_ROLES.TEAM_MEMBER },
  isActive: { type: Boolean, required: true, default: true },
  activeWorkspace: { type: mongoose.Schema.Types.ObjectId, ref: 'Business', default: null },
}, {
  timestamps: true,
  toJSON: { transform: removePassword },
  toObject: { transform: removePassword },
});

userSchema.pre('save', async function () {
  if (this.isModified('password')) {
    this.password = await bcrypt.hash(this.password, PASSWORD_ROUNDS);
  }
});

export default mongoose.model('User', userSchema);
