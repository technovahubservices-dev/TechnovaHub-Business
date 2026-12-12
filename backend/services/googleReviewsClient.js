import { googleBusinessV4Request as request } from './googleBusinessV4Client.js';

const reviewPath = (parent, id) => `${parent}/reviews/${encodeURIComponent(id)}`;

export const googleReviewsClient = {
  list: (token, parent, params, context) => request(token, 'GET', `${parent}/reviews`, { params }, context),
  get: (token, parent, id) => request(token, 'GET', reviewPath(parent, id)),
  updateReply: (token, parent, id, comment) => request(token, 'PUT', `${reviewPath(parent, id)}/reply`, { data: { comment } }),
  deleteReply: (token, parent, id) => request(token, 'DELETE', `${reviewPath(parent, id)}/reply`),
};
