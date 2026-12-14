import { api } from './api';
import { googleId } from './googlePosts';
import { collectKeywordPages } from './googleAnalyticsPagination';
export { normalizePostOperationCounts } from './googleAnalyticsUtils';
const params = ({ business, account, location }, extra, connectionId) => ({ businessId: business.id, accountId: googleId(account), locationId: googleId(location), ...extra, ...(connectionId ? { connectionId } : {}) });
export const googleAnalytics = {
  overview: async (target, range, signal, connectionId) => (await api.get('/google/analytics/overview', { params: params(target, range, connectionId), signal, timeout: 60000 })).data,
  keywords: async (target, range, pageToken, signal, connectionId) => collectKeywordPages(
    async (nextPageToken) => (await api.get('/google/analytics/search-keywords', {
      params: params(target, { ...range, pageSize: 100, pageToken: nextPageToken }, connectionId), signal, timeout: 45000,
    })).data,
    pageToken,
  ),
};
