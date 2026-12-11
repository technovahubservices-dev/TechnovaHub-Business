import { authorization } from './googleBusinessProfileClient.js';

const baseUrl = 'https://mybusiness.googleapis.com/v4/';

export async function googleBusinessV4Request(token, method, resource, options = {}) {
  const response = await authorization(token).request({
    url: baseUrl + resource, method, timeout: 7_000, retry: false, redirect: 'error', ...options,
  });
  const { data } = response;
  // Keep provider metadata available to diagnostics without exposing it as
  // response content or changing the public client response shape.
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    try { Object.defineProperty(data, '__providerMeta', { value: { status: response.status, contentType: response.headers?.['content-type'] ?? response.headers?.get?.('content-type') ?? null }, enumerable: false }); } catch { /* immutable provider payload */ }
  }
  return data;
}
