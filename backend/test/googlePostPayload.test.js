import assert from 'node:assert/strict';
import test from 'node:test';
import { readStoredDraftPayload } from '../services/googlePostPayload.js';

test('stored STANDARD drafts produce the same minimal Local Post payload', () => {
  const result = readStoredDraftPayload({ topicType: 'STANDARD', content: 'Hello', media: [] });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.post, { summary: 'Hello', languageCode: 'en', topicType: 'STANDARD', media: [] });
});

test('stored STANDARD drafts preserve valid short summaries and deduplicate only identical media URLs', () => {
  const first = 'https://example.test/image.jpg';
  const second = 'https://example.test/second.jpg';
  const result = readStoredDraftPayload({ topicType: 'STANDARD', content: 'Four', media: [first, first, second] });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.post, {
    summary: 'Four',
    languageCode: 'en',
    topicType: 'STANDARD',
    media: [
      { mediaFormat: 'PHOTO', sourceUrl: first },
      { mediaFormat: 'PHOTO', sourceUrl: second },
    ],
  });
});

test('stored EVENT drafts preserve the required event schedule', () => {
  const result = readStoredDraftPayload({
    topicType: 'EVENT', content: 'Join us', media: [],
    event: { title: 'Open day', start: '2027-01-20T10:00', end: '2027-01-20T12:00' },
  });
  assert.equal(result.error, undefined);
  assert.equal(result.post.event.title, 'Open day');
  assert.deepEqual(result.post.event.schedule.startDate, { year: 2027, month: 1, day: 20 });
  assert.deepEqual(result.post.event.schedule.startTime, { hours: 10, minutes: 0 });
});

test('stored OFFER drafts preserve event, offer and validated call-to-action rules', () => {
  const result = readStoredDraftPayload({
    topicType: 'OFFER', content: 'Limited offer', media: [],
    event: { title: 'Offer period', start: '2027-01-20', end: '2027-01-22' },
    offer: { couponCode: 'SAVE10', redeemOnlineUrl: 'https://example.test/redeem', termsConditions: 'Terms apply' },
  });
  assert.equal(result.error, undefined);
  assert.equal(result.post.offer.couponCode, 'SAVE10');
  assert.equal(result.post.offer.redeemOnlineUrl, 'https://example.test/redeem');
  assert.equal(result.post.callToAction, undefined);
});

test('stored EVENT and OFFER drafts reject incomplete required structures', () => {
  assert.match(readStoredDraftPayload({ topicType: 'EVENT', content: 'Missing event', media: [] }).error, /event title and dates/i);
  assert.match(readStoredDraftPayload({ topicType: 'OFFER', content: 'Missing event', media: [], event: { title: 'Offer', start: '2027-01-20', end: '2027-01-22' }, offer: { redeemOnlineUrl: 'javascript:alert(1)' } }).error, /valid redemption link/i);
});
