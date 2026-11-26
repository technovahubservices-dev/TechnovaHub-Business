import { api } from './api';
import { googleId } from './googlePosts';

function targetParams({ business, account, location }) {
  return { businessId: business.id, accountId: googleId(account), locationId: googleId(location) };
}

const replyRoute = (reviewId) => `/google/reviews/${encodeURIComponent(reviewId)}/reply`;
const timeout = 45_000;

export const googleReviews = {
  list: async (target, page, signal, connectionId) => (await api.get('/google/reviews', { params: { ...targetParams(target), ...page, connectionId }, signal, timeout })).data,
  reply: async (target, reviewId, comment, connectionId) => (await api.put(replyRoute(reviewId), { comment }, { params: { ...targetParams(target), connectionId }, timeout })).data.reply,
  removeReply: (target, reviewId, connectionId) => api.delete(replyRoute(reviewId), { params: { ...targetParams(target), connectionId }, timeout }),
};
