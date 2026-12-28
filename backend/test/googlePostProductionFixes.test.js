import test from 'node:test';
import assert from 'node:assert/strict';
import { validateAutomaticWeeklySettings } from '../services/googlePostGenerationService.js';
import { automaticWeeklyWeekKey, claimWeeklyProviderAttempt, completeWeeklyProviderAttempt } from '../services/googlePostWeeklyGenerationGuard.js';

const valid = { postingFrequency: 'WEEKLY', timezone: 'Asia/Kolkata', preferredPostingDays: [1], preferredPostingTimes: ['10:00'] };

test('automatic weekly settings require exactly one weekday and one time', () => {
  assert.doesNotThrow(() => validateAutomaticWeeklySettings(valid));
  assert.throws(() => validateAutomaticWeeklySettings({ ...valid, preferredPostingDays: [1, 3] }), /exactly one/);
  assert.throws(() => validateAutomaticWeeklySettings({ ...valid, preferredPostingTimes: ['10:00', '18:00'] }), /exactly one/);
  assert.throws(() => validateAutomaticWeeklySettings({ ...valid, postingFrequency: 'CUSTOM' }), /exactly one/);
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
