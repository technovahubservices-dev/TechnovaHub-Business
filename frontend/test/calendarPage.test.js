import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../src/pages/CalendarPage.jsx', import.meta.url), 'utf8');

test('calendar preserves date composer and local-note actions while distinguishing Google posts', () => {
  assert.match(source, /to=\{`\/posts\?compose=1&day=\$\{key\}`\}/);
  assert.match(source, /api\.post\('\/content\/calendar'/);
  assert.match(source, /entry\.kind === 'GOOGLE_POST'/);
  assert.match(source, /navigate\(`\/posts\?post=\$\{entry\.draft\}`\)/);
  assert.match(source, /: 'Local note'/);
});

test('calendar refreshes after local note changes and does not offer delete for Google operations', () => {
  assert.match(source, /setVersion\(\(v\) => v \+ 1\)/);
  assert.match(source, /entry\.kind === 'GOOGLE_POST' \? <Badge/);
  assert.match(source, /entry\.kind === 'GOOGLE_POST' \? <Badge[\s\S]*: <button/);
});
