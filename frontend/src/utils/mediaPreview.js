export function isVideoMedia(item) {
  return String(item?.mediaFormat || '').toUpperCase() === 'VIDEO';
}

export function mediaPreviewUrl(item) {
  for (const value of [item?.thumbnailUrl, item?.googleUrl]) {
    if (typeof value === 'string' && /^https?:\/\//i.test(value.trim())) return value.trim();
  }
  return null;
}
