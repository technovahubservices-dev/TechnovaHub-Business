import { authorization } from './googleBusinessProfileClient.js';

const baseUrl = 'https://mybusiness.googleapis.com/v4/';

export async function googleBusinessV4Request(token, method, resource, options = {}) {
  const { data } = await authorization(token).request({
    url: baseUrl + resource, method, timeout: 7_000, retry: false, redirect: 'error', ...options,
  });
  return data;
}
