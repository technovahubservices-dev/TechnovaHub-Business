export const DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV = 'TECHNOVAHUB_DEV_WEEKLY_SCHEDULER_BYPASS';
export const DEVELOPMENT_AI_QUOTA_BYPASS_ENV = 'TECHNOVAHUB_DEV_AI_QUOTA_BYPASS';
export const DEVELOPMENT_AI_QUOTA_BYPASS_WORKSPACE_ENV = 'TECHNOVAHUB_DEV_AI_QUOTA_BYPASS_WORKSPACE_ID';
export const DEVELOPMENT_AI_QUOTA_BYPASS_USER_ENV = 'TECHNOVAHUB_DEV_AI_QUOTA_BYPASS_USER_ID';
export const DEVELOPMENT_WEEKLY_AUTOMATION_TEST_ENV = 'TECHNOVAHUB_DEV_WEEKLY_AUTOMATION_TEST';
export const DEVELOPMENT_PROMOTIONAL_IMAGE_TEST_ENV = 'TECHNOVAHUB_DEV_PROMOTIONAL_IMAGE_TEST';
export const PRODUCTION_PROMOTIONAL_IMAGE_TEST_ENV = 'TECHNOVAHUB_PROD_PROMOTIONAL_IMAGE_TEST';
export const PRODUCTION_AI_QUOTA_TEST_MODE_ENV = 'TECHNOVAHUB_PROD_AI_QUOTA_TEST_MODE';
export const PRODUCTION_AI_QUOTA_TEST_WORKSPACE_ENV = 'TECHNOVAHUB_PROD_AI_QUOTA_TEST_WORKSPACE_ID';
export const PRODUCTION_AI_QUOTA_TEST_OWNER_ENV = 'TECHNOVAHUB_PROD_AI_QUOTA_TEST_OWNER_USER_ID';
export const PRODUCTION_AI_QUOTA_TEST_EXPIRES_ENV = 'TECHNOVAHUB_PROD_AI_QUOTA_TEST_EXPIRES_AT';
export const DEVELOPMENT_WEEKLY_GENERATION_LEAD_TIME_MINUTES = 1;
export const DEVELOPMENT_WEEKLY_SLOT_GRACE_MS = 2 * 60 * 1000;

export function isDevelopmentPromotionalImageTestEnabled(env = process.env) {
  return env?.NODE_ENV === 'development'
    && env?.[DEVELOPMENT_PROMOTIONAL_IMAGE_TEST_ENV] === 'true';
}

export function isPromotionalImageTestEnabled(env = process.env) {
  return (env?.NODE_ENV === 'development' && env?.[DEVELOPMENT_PROMOTIONAL_IMAGE_TEST_ENV] === 'true')
    || (env?.NODE_ENV === 'production' && env?.[PRODUCTION_PROMOTIONAL_IMAGE_TEST_ENV] === 'true');
}

export function isDevelopmentWeeklySchedulerBypassEnabled() {
  return process.env.NODE_ENV === 'development'
    && process.env[DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV] === 'true';
}

export function isDevelopmentAIQuotaBypassWorkspace(workspace) {
  return process.env.NODE_ENV === 'development'
    && process.env[DEVELOPMENT_AI_QUOTA_BYPASS_ENV] === 'true'
    && Boolean(String(workspace || '').trim())
    && String(workspace) === String(process.env[DEVELOPMENT_AI_QUOTA_BYPASS_WORKSPACE_ENV] || '').trim();
}

export function isDevelopmentAIQuotaBypassAuthorized({ workspace, userId, business } = {}) {
  if (!isDevelopmentAIQuotaBypassWorkspace(workspace) || !userId || !business) return false;
  const actor = String(userId);
  const isOwner = String(business.owner || '') === actor;
  const isAdministrator = Array.isArray(business.members)
    && business.members.some((member) => String(member?.user || '') === actor && member?.role === 'administrator');
  return (isOwner || isAdministrator)
    && actor === String(process.env[DEVELOPMENT_AI_QUOTA_BYPASS_USER_ENV] || '').trim();
}

export function isProductionAIQuotaTestAuthorized({ workspace, userId, business, now = new Date() } = {}) {
  if (process.env.NODE_ENV !== 'production'
    || process.env[PRODUCTION_AI_QUOTA_TEST_MODE_ENV] !== 'true'
    || !workspace
    || !userId
    || !business
    || String(workspace) !== String(process.env[PRODUCTION_AI_QUOTA_TEST_WORKSPACE_ENV] || '').trim()
    || String(userId) !== String(process.env[PRODUCTION_AI_QUOTA_TEST_OWNER_ENV] || '').trim()
    || String(business.owner || '') !== String(userId)) return false;
  const expiresAt = new Date(process.env[PRODUCTION_AI_QUOTA_TEST_EXPIRES_ENV] || '');
  return Number.isFinite(expiresAt.getTime()) && expiresAt.getTime() > new Date(now).getTime();
}

export function isAIQuotaBypassAuthorized(input = {}) {
  return isDevelopmentAIQuotaBypassAuthorized(input) || isProductionAIQuotaTestAuthorized(input);
}

export function isDevelopmentWeeklyAutomationTestAuthorized({ workspace, userId, business } = {}) {
  return process.env.NODE_ENV === 'development'
    && process.env[DEVELOPMENT_WEEKLY_AUTOMATION_TEST_ENV] === 'true'
    && isDevelopmentAIQuotaBypassAuthorized({ workspace, userId, business });
}

export function weeklyGenerationLeadTimeMinimum() {
  return isDevelopmentWeeklySchedulerBypassEnabled()
    ? DEVELOPMENT_WEEKLY_GENERATION_LEAD_TIME_MINUTES
    : 15;
}

export function developmentWeeklySlotCutoff(now = new Date()) {
  if (!isDevelopmentWeeklySchedulerBypassEnabled()) return new Date(now);
  return new Date(new Date(now).getTime() - DEVELOPMENT_WEEKLY_SLOT_GRACE_MS);
}

export function developmentWeeklyPublicationTime(scheduledAt, now = new Date()) {
  const date = new Date(scheduledAt);
  const current = new Date(now);
  if (!isDevelopmentWeeklySchedulerBypassEnabled() || date > current) return date;
  if (date <= developmentWeeklySlotCutoff(current)) return date;
  return new Date(current.getTime() + 1000);
}
