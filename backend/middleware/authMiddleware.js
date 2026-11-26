import mongoose from 'mongoose';
import { verifyAccessToken } from '../config/jwt.js';
import User from '../models/User.js';

function unauthorized(res) {
  return res.set('WWW-Authenticate', 'Bearer').status(401).json({ error: 'Authentication required.' });
}

export function requireAuth(jwtConfig) {
  return async (req, res, next) => {
    const token = /^Bearer ([^\s]+)$/i.exec(req.get('Authorization') ?? '')?.[1];
    if (!token) {
      return unauthorized(res);
    }

    let claims;
    try {
      claims = verifyAccessToken(token, jwtConfig);
    } catch {
      return unauthorized(res);
    }
    if (!Number.isSafeInteger(claims?.exp) || typeof claims.sub !== 'string' || !mongoose.isObjectIdOrHexString(claims.sub)) {
      return unauthorized(res);
    }

    const user = await User.findOne({ _id: claims.sub, isActive: true })
      .select('name email role isActive activeWorkspace')
      .lean();
    if (!user) {
      return unauthorized(res);
    }

    req.user = user;
    return next();
  };
}
