import { authorization } from './googleBusinessProfileClient.js';
import { googleBusinessV4Request as request } from './googleBusinessV4Client.js';

const path = (parent, id) => `${parent}/media/${encodeURIComponent(id)}`;
export const googlePhotosClient = {
  list: (token, parent, page, customers) => request(token, 'GET', `${parent}/media${customers ? '/customers' : ''}`, { params: page }),
  get: (token, parent, id) => request(token, 'GET', path(parent, id)),
  getCustomer: (token, parent, id) => request(token, 'GET', `${parent}/media/customers/${encodeURIComponent(id)}`),
  start: (token, parent) => request(token, 'POST', `${parent}/media:startUpload`),
  async upload(token, resourceName, bytes, mime) {
    if (typeof resourceName !== 'string' || !/^[A-Za-z0-9_~.=-]+(?:\/[A-Za-z0-9_~.=-]+)*$/.test(resourceName) || resourceName.split('/').some((p) => p === '.' || p === '..')) throw new Error('Invalid upload resource');
    await authorization(token).request({ url: `https://mybusiness.googleapis.com/upload/v1/media/${resourceName.split('/').map(encodeURIComponent).join('/')}`, method: 'POST', params: { uploadType: 'media' }, data: bytes, headers: { 'Content-Type': mime }, timeout: 60000, retry: false, redirect: 'error' });
  },
  create: (token, parent, data) => request(token, 'POST', `${parent}/media`, { data }),
  remove: (token, parent, id) => request(token, 'DELETE', path(parent, id)),
  update: (token, parent, id, category) => request(token, 'PATCH', path(parent, id), { params: { updateMask: 'locationAssociation.category' }, data: { locationAssociation: { category } } }),
};
