export function isVideoMedia(item) {
  return String(item?.mediaFormat || '').toUpperCase() === 'VIDEO';
}

export function mediaPreviewUrl(item) {
  for (const value of [item?.thumbnailUrl, item?.googleUrl]) {
    if (typeof value === 'string' && /^https?:\/\//i.test(value.trim())) return value.trim();
  }
  return null;
}

export const mediaPreviewVariants = ['thumbnail', 'full'];

export function nextMediaPreviewVariant(variant) {
  const index = mediaPreviewVariants.indexOf(variant);
  return index >= 0 ? mediaPreviewVariants[index + 1] || null : 'full';
}

// Only return diagnostic fields that are safe to send to the browser console.
// Axios errors can contain request headers, including the user session token.
export function previewErrorDetails(error) {
  return {
    status: error?.response?.status,
    serverCode: error?.response?.data?.code,
    requestId: error?.response?.data?.requestId,
    code: error?.code,
  };
}
