export const DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV = 'TECHNOVAHUB_DEV_WEEKLY_SCHEDULER_BYPASS';
export const DEVELOPMENT_WEEKLY_GENERATION_LEAD_TIME_MINUTES = 1;
export const DEVELOPMENT_WEEKLY_SLOT_GRACE_MS = 2 * 60 * 1000;

export function isDevelopmentWeeklySchedulerBypassEnabled() {
  return process.env.NODE_ENV === 'development'
    && process.env[DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV] === 'true';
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
