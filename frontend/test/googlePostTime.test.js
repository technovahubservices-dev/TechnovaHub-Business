import assert from 'node:assert/strict';
import test from 'node:test';
import { format12HourTime, formatConfiguredTime, formatZonedDateTime, timePartsFrom24Hour, timeTo24Hour } from '../src/services/googlePostTime.js';

test('24-hour persisted values convert to the 12-hour posting-time picker format', () => {
  assert.deepEqual(timePartsFrom24Hour('18:09'), { hour: '06', minute: '09', period: 'PM' });
  assert.equal(format12HourTime('18:09'), '06:09 PM');
  assert.equal(timeTo24Hour({ hour: '6', minute: '9', period: 'PM' }), '18:09');
});

test('midnight and noon convert without changing the backend time representation', () => {
  assert.equal(format12HourTime('00:00'), '12:00 AM');
  assert.deepEqual(timePartsFrom24Hour('12:00'), { hour: '12', minute: '00', period: 'PM' });
  assert.equal(timeTo24Hour({ hour: '12', minute: '00', period: 'AM' }), '00:00');
  assert.equal(timeTo24Hour({ hour: '12', minute: '00', period: 'PM' }), '12:00');
});

test('configured posting times and saved timestamps display the business timezone', () => {
  const reference = new Date('2026-12-04T12:39:00.000Z');
  assert.equal(formatConfiguredTime('18:09', 'Asia/Kolkata', reference), '06:09 PM IST (Asia/Kolkata)');
  assert.equal(formatZonedDateTime(reference, 'Asia/Kolkata'), 'Dec 4, 2026, 06:09 PM IST (Asia/Kolkata)');
});

test('invalid values fail safely and timezone formatting explicitly falls back', () => {
  assert.equal(timePartsFrom24Hour('25:00'), null);
  assert.equal(timeTo24Hour({ hour: '13', minute: '00', period: 'PM' }), null);
  assert.equal(format12HourTime('not-a-time'), '—');
  assert.equal(formatZonedDateTime('not-a-date', 'UTC'), '—');
  assert.match(formatZonedDateTime('2026-12-04T12:39:00.000Z', 'bad/time'), /UTC.*invalid timezone/);
});
