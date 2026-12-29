import GooglePostWeeklyGeneration from '../models/GooglePostWeeklyGeneration.js';

const isoWeekKey = (date) => {
  const value = new Date(date);
  const day = (value.getUTCDay() + 6) % 7;
  value.setUTCDate(value.getUTCDate() - day + 3);
  const firstThursday = new Date(Date.UTC(value.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round((value - firstThursday) / 604800000);
  return `${value.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
};

export function automaticWeeklyWeekKey({ scheduledAt, timezone = 'UTC' } = {}) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(scheduledAt));
  const values = Object.fromEntries(parts.filter((part) => part.type !== 'literal').map((part) => [part.type, Number(part.value)]));
  return isoWeekKey(new Date(Date.UTC(values.year, values.month - 1, values.day)));
}

export async function claimWeeklyProviderAttempt({ workspace, weekKey, generationSlotKey, kind, now = new Date(), model = GooglePostWeeklyGeneration, leaseMs = 15 * 60 * 1000 } = {}) {
  if (!['TEXT', 'IMAGE'].includes(kind)) throw new Error('Invalid weekly provider kind.');
  const stateField = kind === 'TEXT' ? 'textState' : 'imageState';
  const attemptsField = kind === 'TEXT' ? 'textAttempts' : 'imageAttempts';
  const startedField = kind === 'TEXT' ? 'textStartedAt' : 'imageStartedAt';
  const leaseField = kind === 'TEXT' ? 'textLeaseUntil' : 'imageLeaseUntil';
  const completedStates = ['COMPLETED', 'IN_PROGRESS', 'UNCERTAIN', 'FAILED'];
  const existing = await model.findOneAndUpdate(
    { workspace, weekKey },
    { $setOnInsert: { workspace, weekKey, generationSlotKey, [stateField]: 'NOT_STARTED' } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  ).lean();
  if (completedStates.includes(existing?.[stateField])) return { claimed: false, state: existing[stateField], record: existing };
  const claimed = await model.findOneAndUpdate(
    { _id: existing._id, [stateField]: 'NOT_STARTED' },
    { $set: { [stateField]: 'IN_PROGRESS', [startedField]: now, [leaseField]: new Date(now.getTime() + leaseMs) }, $inc: { [attemptsField]: 1 } },
    { new: true },
  ).lean();
  return claimed ? { claimed: true, state: 'IN_PROGRESS', record: claimed } : { claimed: false, state: 'IN_PROGRESS', record: await model.findById(existing._id).lean() };
}

export async function completeWeeklyProviderAttempt({ id, kind, value, usage, cost, requestId, model = GooglePostWeeklyGeneration } = {}) {
  const stateField = kind === 'TEXT' ? 'textState' : 'imageState';
  const completedField = kind === 'TEXT' ? 'textCompletedAt' : 'imageCompletedAt';
  const update = { $set: { [stateField]: 'COMPLETED', [completedField]: new Date(), ...(kind === 'TEXT' ? { geminiResponse: value } : { media: value }) }, $unset: { [kind === 'TEXT' ? 'textLeaseUntil' : 'imageLeaseUntil']: 1 } };
  if (requestId) update.$set[`providerRequestIds.${kind.toLowerCase()}`] = String(requestId).slice(0, 200);
  if (usage) update.$set[`providerUsage.${kind.toLowerCase()}`] = usage;
  if (cost !== undefined && cost !== null) update.$set[`providerCost.${kind.toLowerCase()}`] = cost;
  return model.findOneAndUpdate({ _id: id, [stateField]: 'IN_PROGRESS' }, update, { new: true }).lean();
}

export async function failWeeklyProviderAttempt({ id, kind, error, uncertain = true, model = GooglePostWeeklyGeneration } = {}) {
  const stateField = kind === 'TEXT' ? 'textState' : 'imageState';
  const leaseField = kind === 'TEXT' ? 'textLeaseUntil' : 'imageLeaseUntil';
  return model.findOneAndUpdate({ _id: id, [stateField]: 'IN_PROGRESS' }, { $set: { [stateField]: uncertain ? 'UNCERTAIN' : 'FAILED', lastError: String(error?.code || error?.message || 'provider_failed').slice(0, 500) }, $unset: { [leaseField]: 1 } }, { new: true }).lean();
}

export { isoWeekKey };
