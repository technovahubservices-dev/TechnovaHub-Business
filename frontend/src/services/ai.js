import { api } from './api';
export const aiApi = { generate: async (brief, signal) => (await api.post('/ai/generate', brief, { signal, timeout: 40_000 })).data };
