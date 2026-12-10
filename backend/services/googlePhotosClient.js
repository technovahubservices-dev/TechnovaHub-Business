import { authorization } from './googleBusinessProfileClient.js';
import { googleBusinessV4Request as request } from './googleBusinessV4Client.js';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';

const path = (parent, id) => `${parent}/media/${encodeURIComponent(id)}`;
export const googlePhotosClient = {
  list: (token, parent, page, customers) => request(token, 'GET', `${parent}/media${customers ? '/customers' : ''}`, { params: page }),
  get: (token, parent, id) => request(token, 'GET', path(parent, id)),
  getCustomer: (token, parent, id) => request(token, 'GET', `${parent}/media/customers/${encodeURIComponent(id)}`),
  start: (token, parent) => request(token, 'POST', `${parent}/media:startUpload`),
  async upload(token, resourceName, bytesOrPath, mime) {
    if (typeof resourceName !== 'string' || !/^[A-Za-z0-9_~.=-]+(?:\/[A-Za-z0-9_~.=-]+)*$/.test(resourceName) || resourceName.split('/').some((p) => p === '.' || p === '..')) throw new Error('Invalid upload resource');
    const isPath = typeof bytesOrPath === 'string';
    const data = isPath ? createReadStream(bytesOrPath) : bytesOrPath;
    const contentLength = isPath ? (await stat(bytesOrPath)).size : bytesOrPath?.length;
    await authorization(token).request({ url: `https://mybusiness.googleapis.com/upload/v1/media/${resourceName.split('/').map(encodeURIComponent).join('/')}`, method: 'POST', params: { uploadType: 'media' }, data, headers: { 'Content-Type': mime, ...(Number.isFinite(contentLength) ? { 'Content-Length': contentLength } : {}) }, timeout: 45_000, retry: false, redirect: 'error', maxContentLength: 75 * 1024 * 1024, maxBodyLength: 75 * 1024 * 1024 });
  },
  create: (token, parent, data) => request(token, 'POST', `${parent}/media`, { data }),
  remove: (token, parent, id) => request(token, 'DELETE', path(parent, id)),
  update: (token, parent, id, category) => request(token, 'PATCH', path(parent, id), { params: { updateMask: 'locationAssociation.category' }, data: { locationAssociation: { category } } }),
};
