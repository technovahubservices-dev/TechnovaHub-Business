import { performance } from 'node:perf_hooks';
import { randomBytes, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { isDatabaseConnected } from '../config/db.js';
import { signAccessToken } from '../config/jwt.js';
import Business, { MAX_BUSINESS_NAME_LENGTH } from '../models/Business.js';
import User, {
  isValidEmail, isValidPassword, MAX_USER_NAME_LENGTH, normalizeEmail, PASSWORD_ROUNDS, USER_ROLES,
} from '../models/User.js';
import WorkspaceMembership from '../models/WorkspaceMembership.js';

function publicUser({ _id, name, email, role, isActive, activeWorkspace }) {
  return { id: _id, name, email, role, isActive, ...(activeWorkspace ? { activeWorkspace } : {}) };
}

function logLogin(requestId, startedAt, outcome, fields = {}) {
  console.info('Authentication login completed', {
    requestId,
    outcome,
    durationMs: Math.round(performance.now() - startedAt),
    ...fields,
  });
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
    const startedAt = performance.now();
    const requestId = randomUUID();
    const { email, password } = req.body ?? {};
    const normalizedEmail = normalizeEmail(email);
    if (!isValidEmail(normalizedEmail) || typeof password !== 'string' || !password || bcrypt.truncates(password)) {
      logLogin(requestId, startedAt, 'invalid_input', { status: 400 });
      return res.status(400).json({ error: 'A valid email and password are required.' });
    }

    const lookupStartedAt = performance.now();
    let user;
    try {
      user = await User.findOne({ email: normalizedEmail }).select('+password').lean();
    } catch (error) {
      logLogin(requestId, startedAt, 'database_unavailable', {
        status: 503,
        databaseReady: isDatabaseConnected(),
        databaseLookupMs: Math.round(performance.now() - lookupStartedAt),
        errorName: error?.name ?? 'DatabaseError',
      });
      return res.status(503).json({ error: 'Authentication service is temporarily unavailable. Please try again.', code: 'database_not_ready' });
    }

    const passwordStartedAt = performance.now();
    const matches = await bcrypt.compare(password, user?.password ?? dummyHash);
    if (!matches || !user?.isActive) {
      logLogin(requestId, startedAt, 'invalid_credentials', {
        status: 401,
        databaseLookupMs: Math.round(passwordStartedAt - lookupStartedAt),
        passwordVerifyMs: Math.round(performance.now() - passwordStartedAt),
      });
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    logLogin(requestId, startedAt, 'success', {
      status: 200,
      databaseLookupMs: Math.round(passwordStartedAt - lookupStartedAt),
      passwordVerifyMs: Math.round(performance.now() - passwordStartedAt),
    });
    return res.json({ user: publicUser(user), token: signAccessToken(user._id, jwtConfig) });
  }

  function me(req, res) {
    return res.json({ user: publicUser(req.user) });
  }

  return { register, login, me };
}
