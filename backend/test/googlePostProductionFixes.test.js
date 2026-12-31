import test from 'node:test';
import assert from 'node:assert/strict';
import { validateAutomaticWeeklySettings, validateGenerationLeadTimeMinutes, weeklyGenerationSlots } from '../services/googlePostGenerationService.js';
import { automaticWeeklyWeekKey, claimWeeklyProviderAttempt, completeWeeklyProviderAttempt } from '../services/googlePostWeeklyGenerationGuard.js';
import { DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV } from '../config/development.js';
import GooglePostAutomationSettings from '../models/GooglePostAutomationSettings.js';

const valid = { postingFrequency: 'WEEKLY', timezone: 'Asia/Kolkata', preferredPostingDays: [1], preferredPostingTimes: ['10:00'] };

test('automatic weekly settings require exactly one weekday and one time', () => {
  assert.doesNotThrow(() => validateAutomaticWeeklySettings(valid));
  assert.throws(() => validateAutomaticWeeklySettings({ ...valid, preferredPostingDays: [1, 3] }), /exactly one/);
  assert.throws(() => validateAutomaticWeeklySettings({ ...valid, preferredPostingTimes: ['10:00', '18:00'] }), /exactly one/);
  assert.throws(() => validateAutomaticWeeklySettings({ ...valid, postingFrequency: 'CUSTOM' }), /exactly one/);
});

test('weekly generation lead time defaults to 24 hours and accepts a 15-minute test window', () => {
  assert.equal(validateGenerationLeadTimeMinutes(1440), 1440);
  assert.equal(validateGenerationLeadTimeMinutes(15), 15);
  assert.throws(() => validateGenerationLeadTimeMinutes(14), (error) => error.code === 'generation_lead_time_invalid');
  assert.throws(() => validateGenerationLeadTimeMinutes(1441), (error) => error.code === 'generation_lead_time_invalid');
  const now = new Date('2026-12-29T12:10:00.000Z'); // 17:40 IST
  const base = { postingFrequency: 'WEEKLY', timezone: 'Asia/Kolkata', preferredPostingDays: [2], preferredPostingTimes: ['18:25'] };
  const defaultSlot = weeklyGenerationSlots(base, now, undefined, { dueOnly: false })[0];
  const shortSlot = weeklyGenerationSlots({ ...base, generationLeadTimeMinutes: 15 }, now, undefined, { dueOnly: false })[0];
  assert.equal(defaultSlot.generationAt.toISOString(), '2026-12-28T12:55:00.000Z');
  assert.equal(shortSlot.generationAt.toISOString(), '2026-12-29T12:40:00.000Z');
});

test('development weekly scheduler bypass accepts a one-minute lead but is locked out outside development', async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousBypass = process.env[DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV];
  try {
    process.env.NODE_ENV = 'development';
    process.env[DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV] = 'true';
    assert.equal(validateGenerationLeadTimeMinutes(1), 1);
    await assert.doesNotReject(() => new GooglePostAutomationSettings({ workspace: '507f1f77bcf86cd799439011', generationLeadTimeMinutes: 1 }).validate());
    const settings = { ...valid, timezone: 'UTC', preferredPostingDays: [2], preferredPostingTimes: ['10:01'], generationLeadTimeMinutes: 1 };
    const now = new Date('2027-01-05T10:00:00.000Z');
    assert.equal(weeklyGenerationSlots(settings, now).length, 1);
    assert.equal(weeklyGenerationSlots(settings, new Date('2027-01-05T10:01:30.000Z')).length, 1);

    process.env.NODE_ENV = 'production';
    assert.throws(() => validateGenerationLeadTimeMinutes(1), (error) => error.code === 'generation_lead_time_invalid');
    assert.throws(() => validateGenerationLeadTimeMinutes(1, { developmentBypass: true }), (error) => error.code === 'generation_lead_time_invalid');
    assert.throws(() => weeklyGenerationSlots(settings, now, undefined, { developmentBypass: true }), (error) => error.code === 'generation_lead_time_invalid');
    await assert.rejects(() => new GooglePostAutomationSettings({ workspace: '507f1f77bcf86cd799439012', generationLeadTimeMinutes: 1 }).validate(), (error) => Boolean(error?.errors?.generationLeadTimeMinutes));

    delete process.env[DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV];
    process.env.NODE_ENV = 'development';
    assert.throws(() => validateGenerationLeadTimeMinutes(1, { developmentBypass: true }), (error) => error.code === 'generation_lead_time_invalid');
    assert.throws(() => weeklyGenerationSlots(settings, now, undefined, { developmentBypass: true }), (error) => error.code === 'generation_lead_time_invalid');
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    if (previousBypass === undefined) delete process.env[DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV];
    else process.env[DEVELOPMENT_WEEKLY_SCHEDULER_BYPASS_ENV] = previousBypass;
  }
});

test('a delayed poll remains eligible only inside the explicit generation-to-publication window', () => {
  const settings = { ...valid, preferredPostingDays: [2], preferredPostingTimes: ['18:25'], generationLeadTimeMinutes: 15 };
  const generationAt = new Date('2026-12-29T12:40:00.000Z');
  const publicationAt = new Date('2026-12-29T12:55:00.000Z');
  assert.equal(weeklyGenerationSlots(settings, new Date('2026-12-29T12:50:00.000Z')).some((slot) => slot.scheduledAt.getTime() === publicationAt.getTime()), true);
  assert.equal(weeklyGenerationSlots(settings, new Date('2026-12-29T12:56:00.000Z')).some((slot) => slot.scheduledAt.getTime() === publicationAt.getTime()), false);
  assert.equal(generationAt.getTime() < publicationAt.getTime(), true);
});

test('weekly ISO key is stable across retries and uses the configured business timezone', () => {
  const input = new Date('2027-01-04T00:30:00.000Z');
  assert.equal(automaticWeeklyWeekKey({ scheduledAt: input, timezone: 'Asia/Kolkata' }), '2027-W01');
  assert.equal(automaticWeeklyWeekKey({ scheduledAt: input, timezone: 'Asia/Kolkata' }), automaticWeeklyWeekKey({ scheduledAt: input, timezone: 'Asia/Kolkata' }));
});

test('weekly provider claim is atomic and completed text is reusable without another claim', async () => {
  let row = { _id: 'weekly-1', workspace: 'w', weekKey: '2027-W01', textState: 'NOT_STARTED', imageState: 'NOT_STARTED' };
  const model = {
    findOneAndUpdate: (filter, update) => {
      if (update.$setOnInsert) return { lean: async () => row };
      if (filter.textState === 'NOT_STARTED' && row.textState === 'NOT_STARTED') { row = { ...row, ...update.$set, textAttempts: 1 }; return { lean: async () => row }; }
      return { lean: async () => null };
    },
    findById: () => ({ lean: async () => row }),
  };
  const claim = await claimWeeklyProviderAttempt({ workspace: 'w', weekKey: '2027-W01', generationSlotKey: 'slot-1', kind: 'TEXT', model });
  assert.equal(claim.claimed, true);
  const completedModel = { findOneAndUpdate: (_filter, update) => { row = { ...row, ...update.$set, geminiResponse: { content: 'saved' } }; return { lean: async () => row }; } };
  await completeWeeklyProviderAttempt({ id: 'weekly-1', kind: 'TEXT', value: { content: 'saved' }, model: completedModel });
  assert.equal(row.textState, 'COMPLETED');
  assert.deepEqual(row.geminiResponse, { content: 'saved' });
});
