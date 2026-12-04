import assert from 'node:assert/strict';
import test from 'node:test';
import { assertTimezone, localDateToUtc } from '../services/postTimezone.js';
test('post timezone validation accepts IANA zones and rejects invalid values', () => { assert.equal(assertTimezone('America/New_York'), 'America/New_York'); assert.throws(() => assertTimezone('Not/AZone'), /Invalid IANA timezone/); });
test('post schedule conversion rejects invalid dates', () => { assert.equal(localDateToUtc('2027-01-02T10:00:00Z', 'UTC').toISOString(), '2027-01-02T10:00:00.000Z'); assert.throws(() => localDateToUtc('bad', 'UTC'), /Invalid scheduled date/); });
