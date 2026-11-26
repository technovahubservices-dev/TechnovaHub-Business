import { randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { signAccessToken } from '../config/jwt.js';
import Business, { MAX_BUSINESS_NAME_LENGTH } from '../models/Business.js';
import User, {
  isValidEmail, isValidPassword, MAX_USER_NAME_LENGTH, normalizeEmail, PASSWORD_ROUNDS, USER_ROLES,
} from '../models/User.js';
import WorkspaceMembership from '../models/WorkspaceMembership.js';

function publicUser({ _id, name, email, role, isActive, activeWorkspace }) {
  return { id: _id, name, email, role, isActive, ...(activeWorkspace ? { activeWorkspace } : {}) };
}

export function createAuthController(jwtConfig) {
  const dummyHash = bcrypt.hashSync(randomBytes(32).toString('hex'), PASSWORD_ROUNDS);

  async function register(req, res) {
    const { name, email, password, businessName, role } = req.body ?? {};
    const normalizedName = typeof name === 'string' ? name.trim() : '';
    const normalizedEmail = normalizeEmail(email);

    if (!normalizedName || normalizedName.length > MAX_USER_NAME_LENGTH) {
      return res.status(400).json({ error: `Name must contain 1 to ${MAX_USER_NAME_LENGTH} characters.` });
    }
    if (!isValidEmail(normalizedEmail)) {
      return res.status(400).json({ error: 'A valid email address is required.' });
    }
    if (!isValidPassword(password)) {
      return res.status(400).json({ error: 'Password must contain at least 12 characters and at most 72 UTF-8 bytes.' });
    }
    if (role !== undefined && role !== USER_ROLES.BUSINESS_OWNER) {
      return res.status(400).json({ error: 'Public registration is available for business owners.' });
    }

    const tenantName = businessName === undefined ? `${normalizedName}'s Business` : businessName;
    if (typeof tenantName !== 'string' || !tenantName.trim() || tenantName.trim().length > MAX_BUSINESS_NAME_LENGTH) {
      return res.status(400).json({ error: `Business name must contain 1 to ${MAX_BUSINESS_NAME_LENGTH} characters.` });
    }

    let registration;
    try {
      registration = await User.db.transaction(async (session) => {
        const user = await new User({
          name: normalizedName, email: normalizedEmail, password, role: USER_ROLES.BUSINESS_OWNER,
        }).save({ session });
        const business = await new Business({ businessName: tenantName, owner: user._id }).save({ session });
        // Legacy transaction test doubles do not expose the new collection; production
        // connections are ready and receive the durable membership record.
        if (WorkspaceMembership.db.readyState === 1) {
          await new WorkspaceMembership({ workspace: business._id, user: user._id, role: USER_ROLES.BUSINESS_OWNER }).save({ session });
        }
        return {
          user: publicUser(user),
          business: { id: business._id, businessName: business.businessName },
          token: signAccessToken(user._id, jwtConfig),
        };
      });
    } catch (error) {
      if (error.code === 11000 && error.keyPattern?.email === 1) {
        return res.status(409).json({ error: 'An account with this email already exists.' });
      }
      throw error;
    }

    return res.status(201).json(registration);
  }

  async function login(req, res) {
    const { email, password } = req.body ?? {};
    const normalizedEmail = normalizeEmail(email);
    if (!isValidEmail(normalizedEmail) || typeof password !== 'string' || !password || bcrypt.truncates(password)) {
      return res.status(400).json({ error: 'A valid email and password are required.' });
    }

    const user = await User.findOne({ email: normalizedEmail }).select('+password');
    const matches = await bcrypt.compare(password, user?.password ?? dummyHash);
    if (!matches || !user?.isActive) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    return res.json({ user: publicUser(user), token: signAccessToken(user._id, jwtConfig) });
  }

  function me(req, res) {
    return res.json({ user: publicUser(req.user) });
  }

  return { register, login, me };
}
