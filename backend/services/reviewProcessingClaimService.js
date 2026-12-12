import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import ReviewProcessingClaim from '../models/ReviewProcessingClaim.js';

export const CLAIM_TTL_MS = 5 * 60_000;
const localClaims = new Map();

const keyFor = ({ workspace, googleConnection, accountId, locationId, reviewId, operationVersion = 'v1' }) =>
  `${workspace}:${googleConnection ?? 'legacy'}:${accountId}:${locationId}:${reviewId}:${operationVersion}`;

const asDate = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};
const futureDate = (value, now) => {
  const date = asDate(value);
  return date && date.getTime() > now.getTime() ? date : null;
};

export async function acquireReviewProcessingClaimResult(identity, { owner = randomUUID(), ttlMs = CLAIM_TTL_MS } = {}) {
  const operationKey = keyFor(identity);
  const now = new Date();
  const claimExpiresAt = new Date(now.getTime() + ttlMs);
  const token = randomUUID();
  if (mongoose.connection.readyState !== 1) {
    const existing = localClaims.get(operationKey);
    const retryAt = futureDate(existing?.nextRetryAt, now) ?? asDate(existing?.claimExpiresAt);
    if (existing && (Boolean(futureDate(existing.nextRetryAt, now)) || (existing.status === 'PROCESSING' && Boolean(futureDate(existing.claimExpiresAt, now))))) return { claim: null, contention: true, retryAt };
    const claim = { ...identity, operationKey, owner, token, status: 'PROCESSING', attemptCount: 1, claimedAt: now, claimExpiresAt };
    localClaims.set(operationKey, claim);
    return { claim, contention: false };
  }
  try {
    const claim = await ReviewProcessingClaim.findOneAndUpdate(
      { operationKey, $and: [
        { $or: [{ nextRetryAt: null }, { nextRetryAt: { $lte: now } }] },
        { $or: [{ claimExpiresAt: { $lte: now } }, { status: { $in: ['GENERATED', 'SKIPPED', 'FAILED', 'RECOVERABLE'] } }] },
      ] },
      { $set: { ...identity, operationKey, owner, token, status: 'PROCESSING', claimedAt: now, claimExpiresAt, completedAt: null, lastErrorCode: null }, $unset: { nextRetryAt: 1 }, $inc: { attemptCount: 1 } },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true, runValidators: true },
    ).lean();
    return { claim, contention: false };
  } catch (error) {
    if (error?.code === 11000) {
      const persisted = await ReviewProcessingClaim.findOne({
        $or: [
          { operationKey },
          {
            workspace: identity.workspace,
            googleConnection: identity.googleConnection,
            accountId: identity.accountId,
            locationId: identity.locationId,
            reviewId: identity.reviewId,
            operationVersion: identity.operationVersion ?? 'v1',
          },
          {
            workspace: identity.workspace,
            accountId: identity.accountId,
            locationId: identity.locationId,
            reviewId: identity.reviewId,
            operationVersion: identity.operationVersion ?? 'v1',
          },
        ],
      }).select('operationKey workspace googleConnection accountId locationId reviewId operationVersion status claimExpiresAt nextRetryAt').lean();
      const retryAt = futureDate(persisted?.nextRetryAt, now) ?? asDate(persisted?.claimExpiresAt);
      const activeLease = persisted?.status === 'PROCESSING' && Boolean(futureDate(persisted.claimExpiresAt, now));
      const futureRetry = Boolean(futureDate(persisted?.nextRetryAt, now));
      const contention = Boolean(activeLease || futureRetry);
      console.warn('Review processing claim duplicate key classified', {
        workspace: String(identity.workspace),
        googleConnection: identity.googleConnection ? String(identity.googleConnection) : 'legacy',
        accountId: String(identity.accountId),
        locationId: String(identity.locationId),
        reviewId: String(identity.reviewId),
        operationVersion: identity.operationVersion ?? 'v1',
        duplicateIndexFields: Object.keys(error.keyPattern ?? {}).slice(0, 8),
        persistedStatus: persisted?.status ?? 'missing',
        persistedClaimExpiresAt: asDate(persisted?.claimExpiresAt)?.toISOString() ?? null,
        persistedNextRetryAt: asDate(persisted?.nextRetryAt)?.toISOString() ?? null,
        persistedOperationKeyMatches: persisted?.operationKey === operationKey,
        contention,
        classification: contention ? 'temporary_contention' : 'terminal_or_unresolved_duplicate',
      });
      if (contention) return { claim: null, contention: true, retryAt };
      return { claim: null, contention: false };
    }
    throw error;
  }
}

export async function acquireReviewProcessingClaim(identity, options) {
  return (await acquireReviewProcessingClaimResult(identity, options)).claim;
}

export async function finishReviewProcessingClaim(claim, status, changes = {}) {
  const filter = { operationKey: claim.operationKey, owner: claim.owner, token: claim.token, status: 'PROCESSING' };
  if (mongoose.connection.readyState !== 1) {
    const current = localClaims.get(claim.operationKey);
    if (!current || current.owner !== claim.owner || current.token !== claim.token || current.status !== 'PROCESSING') return false;
    localClaims.set(claim.operationKey, { ...current, ...changes, status, completedAt: new Date() });
    return true;
  }
  const result = await ReviewProcessingClaim.updateOne(filter, { $set: { ...changes, status, completedAt: new Date() }, $unset: { claimExpiresAt: 1 } });
  return result.matchedCount === 1;
}

export async function releaseReviewProcessingClaim(claim, status = 'RECOVERABLE', changes = {}) {
  return finishReviewProcessingClaim(claim, status, changes);
}

export function renewReviewProcessingClaim(claim, ttlMs = CLAIM_TTL_MS) {
  const claimExpiresAt = new Date(Date.now() + ttlMs);
  if (mongoose.connection.readyState !== 1) {
    const current = localClaims.get(claim.operationKey);
    if (!current || current.owner !== claim.owner || current.token !== claim.token) return Promise.resolve(false);
    current.claimExpiresAt = claimExpiresAt;
    return Promise.resolve(true);
  }
  return ReviewProcessingClaim.updateOne({ operationKey: claim.operationKey, owner: claim.owner, token: claim.token, status: 'PROCESSING' }, { $set: { claimExpiresAt } }).then((result) => result.matchedCount === 1);
}
