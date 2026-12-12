import { authorization } from './googleBusinessProfileClient.js';

const baseUrl = 'https://mybusiness.googleapis.com/v4/';
const diagnosticHeaders = new Set(['content-type', 'x-request-id', 'x-goog-request-id', 'x-google-gfe-request-trace', 'retry-after', 'date']);

function readHeader(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') return headers.get(name) ?? headers.get(name.toLowerCase()) ?? undefined;
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return entry?.[1];
}

function safeHeaders(headers) {
  if (!headers) return {};
  return Object.fromEntries([...diagnosticHeaders]
    .map((name) => [name, readHeader(headers, name)])
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([name, value]) => [name, String(value).replace(/bearer\s+[^\s]+/ig, 'Bearer [redacted]').slice(0, 240)]));
}

function responseShape(data) {
  const type = data === null ? 'null' : Array.isArray(data) ? 'array' : typeof data;
  const objectData = data && typeof data === 'object' ? data : null;
  const nested = objectData?.data && typeof objectData.data === 'object' ? objectData.data : null;
  return {
    responseType: type,
    responseIsNull: data === null,
    responseIsArray: Array.isArray(data),
    topLevelKeys: objectData && !Array.isArray(data) ? Object.keys(data).slice(0, 20) : [],
    nestedKeys: nested && !Array.isArray(nested) ? Object.keys(nested).slice(0, 20) : [],
    serializedResponseByteLength: data === undefined ? null : Buffer.byteLength(JSON.stringify(data) ?? ''),
  };
}

function sanitizedRequestMetadata({ method, resource, options }) {
  const params = options?.params && typeof options.params === 'object' ? options.params : {};
  return {
    apiVersion: 'v4',
    method,
    endpoint: baseUrl + resource,
    query: {
      pageSize: Number.isSafeInteger(Number(params.pageSize)) ? Number(params.pageSize) : undefined,
      orderBy: typeof params.orderBy === 'string' ? params.orderBy.slice(0, 32) : undefined,
      hasPageToken: typeof params.pageToken === 'string' && params.pageToken.length > 0,
    },
  };
}

function responseMetadata(response, context, startedAt, request) {
  const data = response?.data;
  const rawBody = response?.body;
  const rawBodyByteLength = typeof rawBody === 'string' ? Buffer.byteLength(rawBody) : Buffer.isBuffer(rawBody) ? rawBody.byteLength : null;
  return {
    status: Number(response?.status) || null,
    contentType: readHeader(response?.headers, 'content-type') ?? null,
    ...responseShape(data),
    rawBodyByteLength,
    headers: safeHeaders(response?.headers),
    elapsedMs: Date.now() - startedAt,
    ...request,
    scope: context ? {
      workspace: context.workspace == null ? undefined : String(context.workspace),
      connectionId: context.connectionId == null ? undefined : String(context.connectionId),
      accountId: context.accountId == null ? undefined : String(context.accountId),
      locationId: context.locationId == null ? undefined : String(context.locationId),
    } : undefined,
  };
}

function attachMetadata(data, metadata) {
  if (!data || typeof data !== 'object') return data;
  try { Object.defineProperty(data, '__providerMeta', { value: metadata, enumerable: false, configurable: true }); } catch { /* immutable provider payload */ }
  return data;
}

export async function googleBusinessV4Request(token, method, resource, options = {}, context) {
  const startedAt = Date.now();
  const requestMetadata = sanitizedRequestMetadata({ method, resource, options });
  try {
    const response = await authorization(token).request({
      url: baseUrl + resource, method, timeout: 7_000, retry: false, redirect: 'error', ...options,
    });
    return attachMetadata(response.data, responseMetadata(response, context, startedAt, requestMetadata));
  } catch (error) {
    try { Object.defineProperty(error, 'googleProviderMeta', { value: responseMetadata(error?.response, context, startedAt, requestMetadata), enumerable: false, configurable: true }); } catch { /* immutable error */ }
    throw error;
  }
}
