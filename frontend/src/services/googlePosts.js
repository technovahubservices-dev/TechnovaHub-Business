import { api } from './api';
import { googleId } from './googleIds.js';

export { googleId };

const targetStorageKey = (workspaceId, connectionId) => `technovahub.googlePostTarget:${workspaceId}:${connectionId}`;

export function readGooglePostTarget(workspaceId, connectionId) {
  if (!workspaceId || !connectionId) return null;
  try {
    const value = JSON.parse(window.sessionStorage.getItem(targetStorageKey(workspaceId, connectionId)) || 'null');
    return value?.business?.id && value?.account?.id && value?.location?.id ? value : null;
  } catch { return null; }
}

export function persistGooglePostTarget(workspaceId, connectionId, target) {
  if (!workspaceId || !connectionId) return;
  try {
    if (target?.business?.id && target?.account?.id && target?.location?.id) window.sessionStorage.setItem(targetStorageKey(workspaceId, connectionId), JSON.stringify(target));
    else window.sessionStorage.removeItem(targetStorageKey(workspaceId, connectionId));
  } catch { /* in-memory selection remains usable */ }
}

function locationRoute({ business, account, location }) {
  const [businessId, accountId, locationId] = [business.id, googleId(account), googleId(location)].map(encodeURIComponent);
  return `/google/businesses/${businessId}/accounts/${accountId}/locations/${locationId}`;
}

function postRoute(target, postId) {
  return `${locationRoute(target)}/posts${postId ? `/${encodeURIComponent(postId)}` : ''}`;
}

const timeout = 45_000;

export const googlePosts = {
  businesses: async (signal) => (await api.get('/google/businesses', { signal })).data.businesses,
  link: (target, connectionId) => api.put(`${locationRoute(target)}/link`, {}, { params: { connectionId }, timeout }),
  relink: (target, connectionId) => api.post(`${locationRoute(target)}/relink`, {}, { params: { connectionId }, timeout }),
  list: async (target, pageToken, signal, connectionId) => (await api.get(postRoute(target), { params: { pageToken, connectionId }, signal, timeout })).data,
  create: async (target, values, connectionId) => (await api.post(postRoute(target), values, { params: { connectionId }, timeout })).data.post,
  createResult: async (target, values, connectionId) => (await api.post(postRoute(target), values, { params: { connectionId }, timeout })).data,
  update: async (target, postId, values, connectionId) => (await api.patch(postRoute(target, postId), values, { params: { connectionId }, timeout })).data.post,
  remove: (target, postId, connectionId) => api.delete(postRoute(target, postId), { params: { connectionId }, timeout, data: { confirmed: true } }),
};

export const postTypes = { STANDARD: 'Standard update', EVENT: 'Event', OFFER: 'Offer', ALERT: 'Alert' };
export const postActions = { LEARN_MORE: 'Learn more', BOOK: 'Book', ORDER: 'Order online', SHOP: 'Shop', SIGN_UP: 'Sign up', CALL: 'Call' };
const postStates = {
  LIVE: ['Live', 'success'], PROCESSING: ['Processing', 'warning'], REJECTED: ['Rejected', 'warning'],
  SCHEDULED: ['Scheduled for publishing', 'purple'], RECURRING: ['Recurring on Google', 'purple'],
};

export const postState = (value) => postStates[value] ?? ['Status unavailable', 'neutral'];
export const targetComplete = ({ business, account, location }) => Boolean(business && account && location);
