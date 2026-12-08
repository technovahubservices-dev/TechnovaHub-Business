import { google } from 'googleapis';

const requestOptions = { timeout: 7_000, retry: false };

export function authorization(accessToken) {
  const auth = new google.auth.OAuth2();
  auth.setCredentials({ access_token: accessToken });
  return auth;
}

export const googleBusinessProfileClient = {
  async accounts(accessToken, pagination) {
    const api = google.mybusinessaccountmanagement({ version: 'v1', auth: authorization(accessToken) });
    const { data } = await api.accounts.list({
      ...pagination,
      fields: 'accounts(name,accountName),nextPageToken',
    }, requestOptions);
    return data;
  },

  async locations(accessToken, pagination, accountId) {
    const api = google.mybusinessbusinessinformation({ version: 'v1', auth: authorization(accessToken) });
    const { data } = await api.accounts.locations.list({
      ...pagination,
      parent: accountId ? `accounts/${accountId}` : 'accounts/-',
      readMask: 'name,title,storefrontAddress',
      fields: 'locations(name,title,storefrontAddress),nextPageToken',
    }, requestOptions);
    return data;
  },

  async location(accessToken, locationId) {
    const api = google.mybusinessbusinessinformation({ version: 'v1', auth: authorization(accessToken) });
    const { data } = await api.locations.get({
      name: `locations/${String(locationId).replace(/^locations\//, '')}`,
      readMask: 'title,categories,storefrontAddress,serviceArea,profile.description,serviceItems,websiteUri,phoneNumbers',
    }, requestOptions);
    return data;
  },

  async serviceItems(accessToken, locationId) {
    const api = google.mybusinessbusinessinformation({ version: 'v1', auth: authorization(accessToken) });
    const { data } = await api.locations.get({
      name: `locations/${String(locationId).replace(/^locations\//, '')}`,
      readMask: 'serviceItems,metadata,categories',
    }, requestOptions);
    return data;
  },

  async updateServiceItems(accessToken, locationId, serviceItems) {
    const api = google.mybusinessbusinessinformation({ version: 'v1', auth: authorization(accessToken) });
    const { data } = await api.locations.patch({
      name: `locations/${String(locationId).replace(/^locations\//, '')}`,
      updateMask: 'serviceItems',
      requestBody: { serviceItems },
    }, requestOptions);
    return data;
  },

  async attributeMetadata(accessToken, locationId) {
    const api = google.mybusinessbusinessinformation({ version: 'v1', auth: authorization(accessToken) });
    const { data } = await api.attributes.list({
      parent: `locations/${String(locationId).replace(/^locations\//, '')}`,
      pageSize: 200,
    }, requestOptions);
    return data;
  },

  async getAttributes(accessToken, locationId) {
    const api = google.mybusinessbusinessinformation({ version: 'v1', auth: authorization(accessToken) });
    const { data } = await api.locations.getAttributes({
      name: `locations/${String(locationId).replace(/^locations\//, '')}/attributes`,
    }, requestOptions);
    return data;
  },

  async updateAttributes(accessToken, locationId, attributes, attributeMask) {
    const api = google.mybusinessbusinessinformation({ version: 'v1', auth: authorization(accessToken) });
    const { data } = await api.locations.updateAttributes({
      name: `locations/${String(locationId).replace(/^locations\//, '')}/attributes`,
      attributeMask: attributeMask.join(','),
      requestBody: { name: `locations/${String(locationId).replace(/^locations\//, '')}/attributes`, attributes },
    }, requestOptions);
    return data;
  },

  async googleUpdatedAttributes(accessToken, locationId) {
    const api = google.mybusinessbusinessinformation({ version: 'v1', auth: authorization(accessToken) });
    const { data } = await api.locations.attributes.getGoogleUpdated({
      name: `locations/${String(locationId).replace(/^locations\//, '')}/attributes`,
    }, requestOptions);
    return data;
  },

  async updateLocation(accessToken, locationId, profile, updateMask) {
    const api = google.mybusinessbusinessinformation({ version: 'v1', auth: authorization(accessToken) });
    try {
      const { data } = await api.locations.patch({
        name: `locations/${String(locationId).replace(/^locations\//, '')}`,
        updateMask: updateMask.join(','),
        requestBody: profile,
      }, requestOptions);
      return { data };
    } catch (error) {
      return { providerError: error };
    }
  },
};
