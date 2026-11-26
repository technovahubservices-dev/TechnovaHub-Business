import { googleBusinessV4Request as request } from './googleBusinessV4Client.js';

export const googleLocalPostsClient = {
  list: (token, parent, params) => request(token, 'GET', `${parent}/localPosts`, { params }),
  get: (token, name) => request(token, 'GET', name),
  create: (token, parent, data) => request(token, 'POST', `${parent}/localPosts`, { data }),
  update: (token, name, data, updateMask) => request(token, 'PATCH', name, { data, params: { updateMask } }),
  remove: (token, name) => request(token, 'DELETE', name),
};
