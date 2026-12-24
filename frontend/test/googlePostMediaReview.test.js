import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

test('Drive media library exposes secure review controls and status-aware thumbnails', async () => {
  const library = await readFile(new URL('../src/components/GooglePostMediaLibrary.jsx', import.meta.url), 'utf8');
  const api = await readFile(new URL('../src/services/api.js', import.meta.url), 'utf8');
  const styles = await readFile(new URL('../src/App.css', import.meta.url), 'utf8');
  assert.match(library, /PENDING_REVIEW/);
  assert.match(library, /Approve/);
  assert.match(library, /Reject/);
  assert.match(library, /window\.confirm/);
  assert.match(library, /window\.prompt/);
  assert.match(library, /uploadedAt/);
  assert.match(library, /mediaPreview/);
  assert.match(api, /google-post-media\/preview/);
  assert.match(api, /mediaLibrary/);
  assert.match(api, /approveMedia/);
  assert.match(api, /rejectMedia/);
  assert.match(styles, /post-media-thumbnail/);
  assert.match(styles, /max-width: 520px/);
});
