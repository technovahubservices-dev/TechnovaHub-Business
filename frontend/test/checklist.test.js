import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = () => fs.readFileSync(new URL('../src/pages/ChecklistPage.jsx', import.meta.url), 'utf8');

test('checklist page exposes a real loading state before rendering progress', () => {
  const text = source();
  assert.match(text, /useState\(true\)/);
  assert.match(text, /setLoading\(true\)/);
  assert.match(text, /finally\{setLoading\(false\);\}/);
  assert.match(text, /role="status"/);
  assert.match(text, /Loading checklist/);
});
