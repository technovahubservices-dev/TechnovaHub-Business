import jwt from 'jsonwebtoken';

const algorithm = 'HS256';
const scope = { issuer: 'technovahub-business', audience: 'technovahub-business-api' };
const secondsByUnit = { '': 1, s: 1, m: 60, h: 3600, d: 86400 };

export function readJwtConfig(env = process.env) {
  const secret = env.JWT_SECRET?.trim();
  if (!secret || Buffer.byteLength(secret) < 32) {
    throw new Error('JWT_SECRET must contain at least 32 bytes. Use a randomly generated secret.');
  }

  const duration = /^([1-9]\d*)([smhd]?)$/.exec(env.JWT_EXPIRES_IN?.trim() ?? '');
  const expiresIn = duration && Number(duration[1]) * secondsByUnit[duration[2]];
  if (!expiresIn || !Number.isSafeInteger(expiresIn + Math.floor(Date.now() / 1000))) {
    throw new Error('JWT_EXPIRES_IN must be a positive number of seconds or a duration such as 1h.');
  }

  return { secret, expiresIn };
}

export function signAccessToken(userId, { secret, expiresIn }) {
  return jwt.sign({}, secret, { ...scope, algorithm, expiresIn, subject: String(userId) });
}

export function verifyAccessToken(token, { secret }) {
  return jwt.verify(token, secret, { ...scope, algorithms: [algorithm] });
}
