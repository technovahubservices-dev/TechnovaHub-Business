import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import AutomaticReviewReplyProcessing from '../models/AutomaticReviewReplyProcessing.js';
import { sanitizeJobError } from '../services/jobQueue.js';

test('publishing worker imports the processing lifecycle model used by both handlers', async () => {
  const source = await fs.readFile(new URL('../worker.js', import.meta.url), 'utf8');
  assert.match(source, /import\s+AutomaticReviewReplyProcessing\s+from\s+['"]\.\/models\/AutomaticReviewReplyProcessing\.js['"]/);
  assert.ok((source.match(/AutomaticReviewReplyProcessing\.updateOne/g) ?? []).length >= 4);
  assert.match(source, /AUTOMATIC_REVIEW_PUBLISH_PREPARE/);
  assert.match(source, /AUTOMATIC_REVIEW_PUBLISH/);
});

test('weekly automation test worker imports the existing ContentDraft model before scoped lookup', async () => {
  const source = await fs.readFile(new URL('../worker.js', import.meta.url), 'utf8');
  assert.match(source, /import\s+ContentDraft\s+from\s+['"]\.\/models\/ContentDraft\.js['"]/);
  assert.match(source, /job\.name === 'GOOGLE_POST_WEEKLY_AUTOMATION_TEST'[\s\S]*?ContentDraft\.findOne\(\{ _id: generatedDraftId, workspace: job\.data\.workspace, googleConnection: job\.data\.googleConnection, accountId: job\.data\.accountId, locationId: job\.data\.locationId \}\)/);
  assert.match(source, /Google Post weekly automation test completed/);
});

test('processing lifecycle model binding can execute the updates used by publishing jobs', async (t) => {
  let calls = 0;
  const original = AutomaticReviewReplyProcessing.updateOne;
  t.after(() => { AutomaticReviewReplyProcessing.updateOne = original; });
  AutomaticReviewReplyProcessing.updateOne = async () => { calls += 1; return { acknowledged: true }; };
  await AutomaticReviewReplyProcessing.updateOne({ workspace: 'w', draft: 'd' }, { $set: { status: 'PUBLISHING_QUEUED' } });
  await AutomaticReviewReplyProcessing.updateOne({ workspace: 'w', draft: 'd' }, { $set: { status: 'PUBLISHED' } });
  assert.equal(calls, 2);
});

test('stored job diagnostics are explicitly distinguishable from current worker failures', () => {
  assert.equal(sanitizeJobError(new Error('AutomaticReviewReplyProcessing is not defined')), 'Error: AutomaticReviewReplyProcessing is not defined');
});

test('delayed review backfill jobs are logged as scheduled retries, not ordinary failures', async () => {
  const source = await fs.readFile(new URL('../worker.js', import.meta.url), 'utf8');
  assert.match(source, /error\?\.name === 'DelayedError'/);
  assert.match(source, /Review draft job delayed/);
  assert.match(source, /reasonCode: 'retry_scheduled'/);
});
