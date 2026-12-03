import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';

test('publishing worker imports the processing lifecycle model used by both handlers', async () => {
  const source = await fs.readFile(new URL('../worker.js', import.meta.url), 'utf8');
  assert.match(source, /import\s+AutomaticReviewReplyProcessing\s+from\s+['"]\.\/models\/AutomaticReviewReplyProcessing\.js['"]/);
  assert.ok((source.match(/AutomaticReviewReplyProcessing\.updateOne/g) ?? []).length >= 4);
  assert.match(source, /AUTOMATIC_REVIEW_PUBLISH_PREPARE/);
  assert.match(source, /AUTOMATIC_REVIEW_PUBLISH/);
});
