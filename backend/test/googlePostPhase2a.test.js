import assert from 'node:assert/strict';
import test from 'node:test';
import { assertTimezone, localDateToUtc } from '../services/postTimezone.js';
import { validateCalendarSettings } from '../services/googlePostGenerationService.js';
test('post timezone validation accepts IANA zones and rejects invalid values', () => { assert.equal(assertTimezone('America/New_York'), 'America/New_York'); assert.equal(assertTimezone('Asia/Kolkata'), 'Asia/Kolkata'); assert.equal(assertTimezone('UTC'), 'UTC'); assert.throws(() => assertTimezone('Not/AZone'), /Invalid IANA timezone/); });
test('post schedule conversion rejects invalid dates', () => { assert.equal(localDateToUtc('2027-01-02T10:00:00Z', 'UTC').toISOString(), '2027-01-02T10:00:00.000Z'); assert.throws(() => localDateToUtc('bad', 'UTC'), /Invalid scheduled date/); });
test('calendar validation accepts Asia/Kolkata for scheduler execution', () => { assert.doesNotThrow(() => validateCalendarSettings({ postingFrequency: 'WEEKLY', timezone: 'Asia/Kolkata', preferredPostingDays: [1], preferredPostingTimes: ['15:12'] })); });
