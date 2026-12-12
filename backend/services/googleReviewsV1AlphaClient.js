import { authorization } from './googleBusinessProfileClient.js';

const endpoint = 'https://businessprofilereviews.googleapis.com/v1alpha/';
const listFields = new Set(['reviews', 'totalSize', 'nextPageToken']);
const orderings = new Set(['rating', 'rating desc', 'updateTime desc']);
const validId = (value) => typeof value === 'string' && value.length > 0 && !/[^A-Za-z0-9_-]/.test(value);

function locationParent(linkedParent) {
  const match = typeof linkedParent === 'string' && linkedParent.match(/^accounts\/([A-Za-z0-9_-]+)\/locations\/([A-Za-z0-9_-]+)$/);
  if (!match || match[0] !== linkedParent) throw new TypeError('Expected a linked Google account/location resource.');
  return `locations/${match[2]}`;
}

function invalidResponse() {
  return Object.assign(new Error('Unexpected Google Reviews v1alpha response shape.'), { code: 'unexpected_response_shape' });
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function validateReview(review, parent, expectedId) {
  if (!isRecord(review) || typeof review.name !== 'string') throw invalidResponse();
  const id = review.name.split('/').at(-1);
  if (!validId(id) || review.name !== `${parent}/reviews/${id}`
    || (expectedId !== undefined && expectedId !== id)
    || (review.reviewId !== undefined && review.reviewId !== id)
    || (review.starRating !== undefined && (!Number.isInteger(review.starRating) || review.starRating < 1 || review.starRating > 5))) {
    throw invalidResponse();
  }
  return review;
}

async function read(token, path, params) {
  const { data } = await authorization(token).request({
    url: endpoint + path, method: 'GET', params, timeout: 7_000, retry: false, redirect: 'error',
  });
  return data;
}

// Read-only adapter for offline contract tests and a future scoped pilot.
// Callers must authorize the exact workspace, connection and linked parent before use.
export const googleReviewsV1AlphaClient = {
  async list(token, linkedParent, { pageSize = 50, orderBy = 'updateTime desc', pageToken } = {}) {
    const parent = locationParent(linkedParent);
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 50 || !orderings.has(orderBy)
      || (pageToken !== undefined && (typeof pageToken !== 'string' || !pageToken))) {
      throw new TypeError('Invalid Google Reviews v1alpha pagination options.');
    }
    const data = await read(token, `${parent}/reviews`, { pageSize, orderBy, ...(pageToken ? { pageToken } : {}) });
    if (!isRecord(data)) throw invalidResponse();
    const keys = Object.keys(data);
    if (!keys.length || keys.some((key) => !listFields.has(key))
      || (data.reviews !== undefined && !Array.isArray(data.reviews))
      || (data.totalSize !== undefined && (!Number.isSafeInteger(data.totalSize) || data.totalSize < 0))
      || (data.nextPageToken !== undefined && typeof data.nextPageToken !== 'string')
      || (data.reviews === undefined && data.totalSize !== 0 && !data.nextPageToken)
      || (data.totalSize > 0 && !data.reviews?.length && !data.nextPageToken)
      || (data.totalSize === 0 && (data.reviews?.length || data.nextPageToken))) {
      throw invalidResponse();
    }
    for (const review of data.reviews ?? []) validateReview(review, parent);
    return data;
  },

  async get(token, linkedParent, reviewId) {
    const parent = locationParent(linkedParent);
    if (!validId(reviewId)) {
      throw new TypeError('Invalid Google review ID.');
    }
    return validateReview(await read(token, `${parent}/reviews/${reviewId}`), parent, reviewId);
  },
};
