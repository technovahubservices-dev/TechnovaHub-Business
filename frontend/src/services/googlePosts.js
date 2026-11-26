import { api } from './api';

export const googleId = (resource) => resource?.id.split('/').at(-1);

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
  link: (target) => api.put(`${locationRoute(target)}/link`, {}, { timeout }),
  relink: (target, connectionId) => api.post(`${locationRoute(target)}/relink`, {}, { params: { connectionId }, timeout }),
  list: async (target, pageToken, signal, connectionId) => (await api.get(postRoute(target), { params: { pageToken, connectionId }, signal, timeout })).data,
  create: async (target, values, connectionId) => (await api.post(postRoute(target), values, { params: { connectionId }, timeout })).data.post,
  update: async (target, postId, values, connectionId) => (await api.patch(postRoute(target, postId), values, { params: { connectionId }, timeout })).data.post,
  remove: (target, postId, connectionId) => api.delete(postRoute(target, postId), { params: { connectionId }, timeout, data: { confirmed: true } }),
};

export const postTypes = { STANDARD: 'Standard update', EVENT: 'Event', OFFER: 'Offer', ALERT: 'Alert' };
export const postActions = { LEARN_MORE: 'Learn more', BOOK: 'Book', ORDER: 'Order online', SHOP: 'Shop', SIGN_UP: 'Sign up', CALL: 'Call' };
const postStates = {
  LIVE: ['Live', 'success'], PROCESSING: ['Processing', 'warning'], REJECTED: ['Rejected', 'warning'],
  SCHEDULED: ['Scheduled on Google', 'purple'], RECURRING: ['Recurring on Google', 'purple'],
};

export const postState = (value) => postStates[value] ?? ['Status unavailable', 'neutral'];
export const targetComplete = ({ business, account, location }) => Boolean(business && account && location);
