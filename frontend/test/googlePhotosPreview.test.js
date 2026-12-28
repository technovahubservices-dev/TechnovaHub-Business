import assert from 'node:assert/strict';
import test from 'node:test';
import { isVideoMedia, mediaPreviewUrl, mediaPreviewVariants, nextMediaPreviewVariant, previewErrorDetails } from '../src/utils/mediaPreview.js';
import { createObjectUrlTracker } from '../src/utils/objectUrlTracker.js';

test('video previews prefer thumbnailUrl and fall back to googleUrl', () => {
  assert.equal(isVideoMedia({ mediaFormat: 'VIDEO' }), true);
  assert.equal(mediaPreviewUrl({ mediaFormat: 'VIDEO', thumbnailUrl: 'https://example.test/thumb.jpg', googleUrl: 'https://example.test/preview.jpg' }), 'https://example.test/thumb.jpg');
  assert.equal(mediaPreviewUrl({ mediaFormat: 'VIDEO', googleUrl: 'https://example.test/preview.jpg' }), 'https://example.test/preview.jpg');
  assert.equal(mediaPreviewUrl({ mediaFormat: 'VIDEO', thumbnailUrl: 'not-a-url' }), null);
  assert.equal(mediaPreviewUrl({ mediaFormat: 'VIDEO' }), null);
});

test('photo previews retain existing google and thumbnail URL behavior', () => {
  assert.equal(isVideoMedia({ mediaFormat: 'PHOTO' }), false);
  assert.equal(mediaPreviewUrl({ mediaFormat: 'PHOTO', googleUrl: 'https://example.test/photo.jpg' }), 'https://example.test/photo.jpg');
  assert.equal(mediaPreviewUrl({ mediaFormat: 'PHOTO', thumbnailUrl: 'https://example.test/thumb.jpg' }), 'https://example.test/thumb.jpg');
});

test('Drive preview retries the full authenticated file after a thumbnail failure', () => {
  assert.deepEqual(mediaPreviewVariants, ['thumbnail', 'full']);
  assert.equal(nextMediaPreviewVariant('thumbnail'), 'full');
  assert.equal(nextMediaPreviewVariant('full'), null);
  assert.equal(nextMediaPreviewVariant('unknown'), 'full');
});

test('preview diagnostics exclude request headers and access tokens', () => {
  const details = previewErrorDetails({
    code: 'ERR_BAD_RESPONSE',
    config: { headers: { Authorization: 'Bearer frontend-secret' } },
    response: { status: 404, data: { code: 'drive_file_not_found', requestId: 'request-1' } },
  });
  assert.deepEqual(details, { status: 404, serverCode: 'drive_file_not_found', requestId: 'request-1', code: 'ERR_BAD_RESPONSE' });
  assert.equal(JSON.stringify(details).includes('frontend-secret'), false);
});

test('object URL tracker revokes replaced and unmounted preview resources exactly once', () => {
  const revoked = [];
  let sequence = 0;
  const tracker = createObjectUrlTracker({
    createObjectURL: () => `blob:preview-${++sequence}`,
    revokeObjectURL: (url) => revoked.push(url),
  });
  const thumbnail = tracker.track({ type: 'image/jpeg' });
  const full = tracker.track({ type: 'image/jpeg' });
  tracker.revoke(thumbnail);
  tracker.revoke(thumbnail);
  tracker.revokeAll();
  tracker.revokeAll();
  assert.deepEqual(revoked, [thumbnail, full]);
});
