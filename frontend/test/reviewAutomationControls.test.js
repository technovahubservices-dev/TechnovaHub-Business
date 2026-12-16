import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync(new URL('../src/components/ReviewAutomationControls.jsx', import.meta.url), 'utf8');

test('review publishing failures are presented as historical, not actionable', () => {
  assert.match(source, /historical publishing failure/);
  assert.match(source, /later confirmed repl/);
  assert.match(source, /not found by Google/);
  assert.match(source, /Currently actionable unresolved replies/);
  assert.doesNotMatch(source, /publishing failure.*need review/);
});
