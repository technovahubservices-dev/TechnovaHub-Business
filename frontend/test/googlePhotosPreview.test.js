import assert from 'node:assert/strict';
import test from 'node:test';
import { isVideoMedia, mediaPreviewUrl } from '../src/utils/mediaPreview.js';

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
