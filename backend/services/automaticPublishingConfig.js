// Server-side safety configuration. Queue payloads never influence these flags.
export function isStrictTrue(value) { return value === 'true'; }
export function automaticPublishingEnabled(env = process.env) { return isStrictTrue(env.AUTOMATIC_REVIEW_PUBLISHING_ENABLED); }
export function shadowModeEnabled(env = process.env) { return isStrictTrue(env.AUTOMATIC_REVIEW_PUBLISHING_SHADOW_MODE); }
// Optional, temporary safety fence for a controlled single-review exercise.
// It is inert unless both values are supplied; an expired or incomplete fence fails closed.
export function singleReviewTestAllows(reviewId, env = process.env, now = Date.now()) {
  const target = String(env.AUTOMATIC_REVIEW_PUBLISH_SINGLE_REVIEW_ID ?? '').trim();
  const workspace = String(env.AUTOMATIC_REVIEW_PUBLISH_SINGLE_WORKSPACE_ID ?? '').trim();
  const expiresAt = String(env.AUTOMATIC_REVIEW_PUBLISH_SINGLE_REVIEW_EXPIRES_AT ?? '').trim();
  if (!target && !workspace && !expiresAt) return true;
  if (!target || !workspace || !expiresAt) return false;
  const expiry = Date.parse(expiresAt);
  return Number.isFinite(expiry) && expiry > now && String(reviewId) === target;
}
export function publishingSafetyState(env = process.env) {
  return { automaticPublishingEnabled: automaticPublishingEnabled(env), shadowModeEnabled: shadowModeEnabled(env), failClosed: true };
}
