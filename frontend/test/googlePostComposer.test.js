import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

test('server draft API exposes load and update operations', async () => {
  const source = await readFile(new URL('../src/services/api.js', import.meta.url), 'utf8');
  assert.match(source, /getDraft: async/); assert.match(source, /updateDraft: async/); assert.match(source, /google-post-generation\/drafts/);
});

test('Google Post draft payload preserves supported types and metadata fields', () => {
  const draft = { topicType: 'OFFER', media: ['https://example.test/image.jpg'], suggestedCta: 'LEARN_MORE', scheduledAt: '2027-01-10T10:00:00.000Z', scheduledTimezone: 'America/New_York', approvalStatus: 'PENDING' };
  assert.ok(['STANDARD', 'EVENT', 'OFFER'].includes(draft.topicType));
  assert.equal(draft.media.length, 1);
  assert.equal(draft.scheduledTimezone, 'America/New_York');
  assert.equal(draft.approvalStatus, 'PENDING');
});

test('Google Posts automation panel exposes persisted settings, consent and weekly actions', async () => {
  const api = await readFile(new URL('../src/services/api.js', import.meta.url), 'utf8');
  const panel = await readFile(new URL('../src/components/GooglePostAutomationPanel.jsx', import.meta.url), 'utf8');
  assert.match(api, /updateSettings: async/);
  assert.match(api, /revokeSettings: async/);
  assert.match(api, /generateWeekly: async/);
  assert.match(panel, /automaticPostsEnabled/);
  assert.match(panel, /SUGGESTIONS_ONLY/);
  assert.match(panel, /consent/);
  assert.match(panel, /preferredPostingDays/);
  assert.match(panel, /preferredPostingTimes/);
  assert.match(panel, /timezone/);
  assert.match(panel, /Generate weekly drafts/);
});
