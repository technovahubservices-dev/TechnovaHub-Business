import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('Photos UI exposes video upload, format filters and truthful preview guidance', () => {
  const source = fs.readFileSync(new URL('../src/pages/PhotosPage.jsx', import.meta.url), 'utf8');
  assert.match(source, /mediaFormat/);
  assert.match(source, /Video/);
  assert.match(source, /75 MB/);
  assert.match(source, /Filter media format/);
  assert.match(source, /mediaFormat === 'VIDEO'/);
  assert.match(source, /googlePhotos\.upload/);
});
