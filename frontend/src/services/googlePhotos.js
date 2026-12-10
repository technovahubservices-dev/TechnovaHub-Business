import { api } from './api';
import { googleId } from './googlePosts';
const params = ({ business, account, location }, connectionId) => ({ businessId: business.id, accountId: googleId(account), locationId: googleId(location), ...(connectionId ? { connectionId } : {}) });
export const googlePhotos = {
  list: async (target, customer, pageToken, signal, connectionId) => (await api.get(`/google/photos${customer ? '/customers' : ''}`, { params: { ...params(target, connectionId), pageSize: 30, pageToken }, signal, timeout: 45000 })).data,
  upload: async (target, file, category, onUploadProgress, connectionId, mediaFormat = 'PHOTO') => { const data = new FormData(); data.append('file', file); data.append('category', category); data.append('mediaFormat', mediaFormat); return (await api.post('/google/photos', data, { params: params(target, connectionId), onUploadProgress, timeout: 90000 })).data; },
  remove: (target, id, connectionId) => api.delete(`/google/photos/${encodeURIComponent(id)}`, { params: params(target, connectionId), timeout: 45000 }),
  update: (target, id, category, connectionId) => api.patch(`/google/photos/${encodeURIComponent(id)}`, { category }, { params: params(target, connectionId), timeout: 45000 }),
};
