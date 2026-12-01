import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('Render proxy trust is limited to one hop', async () => {
  const source = await readFile(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(source, /app\.set\(['"]trust proxy['"],\s*1\)/);
  assert.doesNotMatch(source, /trust proxy['"],\s*true/);
});
