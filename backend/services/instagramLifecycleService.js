import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import InstagramConnection from '../models/InstagramConnection.js';
import InstagramDataDeletionRequest from '../models/InstagramDataDeletionRequest.js';

const safeCode = () => randomBytes(18).toString('hex');
const hashSubject = (value, secret) => createHmac('sha256', secret).update(`instagram-subject:${String(value)}`).digest('hex');

function decodePart(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try { return Buffer.from(value, 'base64url'); } catch { return null; }
}

export function verifyMetaSignedRequest(signedRequest, appSecret) {
  if (!appSecret || typeof signedRequest !== 'string') throw Object.assign(new Error('Invalid Meta signed request.'), { code: 'invalid_signed_request', status: 400 });
  const parts = signedRequest.split('.');
  if (parts.length !== 2) throw Object.assign(new Error('Invalid Meta signed request.'), { code: 'invalid_signed_request', status: 400 });
  const [encodedSignature, encodedPayload] = parts;
  const signature = decodePart(encodedSignature);
  const payloadBytes = decodePart(encodedPayload);
  if (!signature || signature.length !== 32 || !payloadBytes) throw Object.assign(new Error('Invalid Meta signed request.'), { code: 'invalid_signed_request', status: 400 });
  const expected = createHmac('sha256', appSecret).update(encodedPayload).digest();
  if (!timingSafeEqual(signature, expected)) throw Object.assign(new Error('Invalid Meta signed request.'), { code: 'invalid_signed_request', status: 400 });
  let payload;
  try { payload = JSON.parse(payloadBytes.toString('utf8')); } catch { throw Object.assign(new Error('Invalid Meta signed request.'), { code: 'invalid_signed_request', status: 400 }); }
  if (payload?.algorithm && String(payload.algorithm).toUpperCase() !== 'HMAC-SHA256') throw Object.assign(new Error('Invalid Meta signed request.'), { code: 'invalid_signed_request', status: 400 });
  if (!payload?.user_id || typeof payload.user_id !== 'string' || payload.user_id.length > 256) throw Object.assign(new Error('Invalid Meta signed request.'), { code: 'invalid_signed_request', status: 400 });
  return { userId: payload.user_id };
}

export function createInstagramLifecycleService({ config, connectionModel = InstagramConnection, deletionModel = InstagramDataDeletionRequest, now = () => new Date() } = {}) {
  if (!config?.appSecret) throw new Error('Meta app secret is required for Instagram lifecycle callbacks.');

  // Lifecycle callbacks identify the Meta app user, not the selected
  // professional Instagram account. Never fall back to instagramAccountId.
  const subjectFilter = (userId) => ({ metaUserId: userId });
  const revokeLocalAccess = async (userId) => {
    const result = await connectionModel.updateMany(subjectFilter(userId), {
      $set: { status: 'DISCONNECTED', disconnectedAt: now() },
      $unset: { credentials: 1, tokenMetadata: 1, pendingAccounts: 1 },
    });
    return Number(result.modifiedCount ?? result.nModified ?? 0);
  };
  const deleteLocalMetaData = async (userId) => {
    const result = await connectionModel.updateMany(subjectFilter(userId), {
      $set: { status: 'DISCONNECTED', disconnectedAt: now() },
      $unset: {
        credentials: 1, tokenMetadata: 1, pendingAccounts: 1, metaUserId: 1,
        instagramAccountId: 1, instagramUsername: 1, clientBusinessId: 1,
        grantedPermissions: 1, connectedAt: 1, lastVerifiedAt: 1,
      },
    });
    return Number(result.modifiedCount ?? result.nModified ?? 0);
  };

  async function deauthorize(signedRequest) {
    const { userId } = verifyMetaSignedRequest(signedRequest, config.appSecret);
    const affectedConnections = await revokeLocalAccess(userId);
    return { affectedConnections };
  }

  async function requestDeletion(signedRequest) {
    const { userId } = verifyMetaSignedRequest(signedRequest, config.appSecret);
    const requestHash = hashSubject(userId, config.appSecret);
    const existing = await deletionModel.findOne({ requestHash }).lean();
    if (existing) return { confirmationCode: existing.confirmationCode, status: existing.status, affectedConnections: existing.affectedConnections };
    const affectedConnections = await deleteLocalMetaData(userId);
    const confirmationCode = safeCode();
    try {
      const created = await deletionModel.create({ requestHash, confirmationCode, status: 'COMPLETED', affectedConnections, requestedAt: now(), completedAt: now() });
      return { confirmationCode: created.confirmationCode, status: created.status, affectedConnections: created.affectedConnections };
    } catch (error) {
      if (error?.code !== 11000) throw error;
      const duplicate = await deletionModel.findOne({ requestHash }).lean();
      if (!duplicate) throw error;
      return { confirmationCode: duplicate.confirmationCode, status: duplicate.status, affectedConnections: duplicate.affectedConnections };
    }
  }

  async function status(confirmationCode) {
    if (!/^[a-f0-9]{36}$/i.test(String(confirmationCode || ''))) return null;
    return deletionModel.findOne({ confirmationCode: String(confirmationCode).toLowerCase() }).select('confirmationCode status requestedAt completedAt').lean();
  }

  return { deauthorize, requestDeletion, status, revokeLocalAccess };
}
