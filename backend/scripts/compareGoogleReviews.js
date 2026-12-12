import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import { verifyAccessToken } from '../config/jwt.js';
import { authorization } from '../services/googleBusinessProfileClient.js';
import { decryptToken } from '../utils/tokenEncryption.js';

const { MongoClient, ObjectId } = mongoose.mongo;
const params = { pageSize: 50, orderBy: 'updateTime desc' };
const requestIdHeaders = ['x-request-id', 'x-goog-request-id', 'x-google-gfe-request-trace', 'x-cloud-trace-context'];
const knownKeys = new Set(['reviews', 'averageRating', 'totalReviewCount', 'totalSize', 'nextPageToken', 'data', 'error']);
const idPattern = /^[0-9a-f]{24}$/i;
class DiagnosticError extends Error {
  constructor(code) {
    super(code);
    this.diagnosticCode = code;
  }
}
const fail = (code) => new DiagnosticError(code);

function parseTarget(value) {
  const [workspace, connectionId, accountId, locationId, extra] = String(value ?? '').split(',');
  if (!idPattern.test(workspace) || !idPattern.test(connectionId ?? '') ||
    !/^\d{1,32}$/.test(accountId ?? '') || !/^\d{1,32}$/.test(locationId ?? '') ||
    /\s/.test(value) || extra !== undefined) throw fail('invalid_target');
  return { workspace, connectionId, accountId, locationId };
}

function principal(session, secret) {
  try {
    if (!session || !secret || Buffer.byteLength(secret) < 32) throw new Error();
    const { sub, exp } = verifyAccessToken(session, { secret });
    if (typeof sub !== 'string' || !idPattern.test(sub) || sub.length !== 24 || !Number.isFinite(exp)) throw new Error();
    return new ObjectId(sub);
  } catch {
    throw fail('invalid_operator_session');
  }
}

async function authorizedTarget(db, target, actor, encryptionKey) {
  const workspace = new ObjectId(target.workspace);
  const connectionId = new ObjectId(target.connectionId);
  const accountResource = `accounts/${target.accountId}`;
  const locationResource = `${accountResource}/locations/${target.locationId}`;
  const projection = { _id: 1 };
  const [owner, user, membership] = await Promise.all([
    db.collection('businesses').findOne({ _id: workspace, owner: actor }, { projection }),
    db.collection('users').findOne({ _id: actor, isActive: true }, { projection }),
    db.collection('workspacememberships').findOne({ workspace, user: actor, status: 'active' }, { projection }),
  ]);
  if (!owner || !user || !membership) throw fail('workspace_access_denied');

  const link = await db.collection('googlelocationlinks').findOne({
    workspace, googleConnection: connectionId, accountResource, locationResource, status: 'linked',
  }, { projection });
  if (!link) throw fail('location_link_missing_or_mismatched');

  const connection = await db.collection('googleconnections').findOne({
    _id: connectionId, workspace, user: actor, reconnectRequired: { $ne: true }, disconnectPending: { $ne: true },
  }, { projection: { 'credentials.access': 1, 'credentials.expiresAt': 1 } });
  if (!connection?.credentials?.access) throw fail('connection_unavailable');
  if (!(connection.credentials.expiresAt instanceof Date) || !(connection.credentials.expiresAt.getTime() > Date.now() + 30_000)) {
    throw fail('fresh_access_token_required');
  }
  try {
    return { ...target, locationResource, token: decryptToken(connection.credentials.access, encryptionKey, `google:${actor}:access`) };
  } catch {
    throw fail('access_token_decryption_failed');
  }
}

function summarize(response, token, totalField) {
  const data = response?.data;
  const isObject = data !== null && typeof data === 'object' && !Array.isArray(data);
  const keys = isObject ? Object.keys(data) : [];
  const nested = data?.data;
  const nestedKeys = nested && typeof nested === 'object' && !Array.isArray(nested) ? Object.keys(nested) : [];
  const headers = new Headers(response?.headers);
  const requestIds = {};
  for (const header of requestIdHeaders) {
    const value = headers.get(header);
    if (value && value.length <= 180 && /^[\w.:/;=+-]+$/.test(value) && !value.includes(token)) requestIds[header] = value;
  }
  const rawContentType = headers.get('content-type') ?? '';
  const contentType = /^[\w.+-]+\/[\w.+-]+(?:;\s*charset=[\w-]+)?$/i.test(rawContentType) && !rawContentType.includes(token)
    ? rawContentType : null;
  const providerTotal = Number.isSafeInteger(data?.[totalField]) && data[totalField] >= 0 ? data[totalField] : null;
  return {
    httpStatus: Number.isInteger(response?.status) ? response.status : null,
    contentType,
    responseType: data === null ? 'null' : Array.isArray(data) ? 'array' : typeof data,
    emptyObject: isObject && keys.length === 0,
    emptyString: data === '',
    responseKeys: keys.filter((key) => knownKeys.has(key)),
    unknownKeyCount: keys.filter((key) => !knownKeys.has(key)).length,
    nestedKeys: nestedKeys.filter((key) => knownKeys.has(key)),
    unknownNestedKeyCount: nestedKeys.filter((key) => !knownKeys.has(key)).length,
    pageReviewCount: Array.isArray(data?.reviews) ? data.reviews.length : null,
    providerTotal,
    hasNextPage: typeof data?.nextPageToken === 'string' && data.nextPageToken.length > 0,
    requestIds,
  };
}

async function compareTarget(target, request) {
  const { token, locationResource, ...identity } = target;
  const endpoints = [
    ['v4', `https://mybusiness.googleapis.com/v4/${locationResource}/reviews`, 'totalReviewCount'],
    ['v1alpha', `https://businessprofilereviews.googleapis.com/v1alpha/locations/${identity.locationId}/reviews`, 'totalSize'],
  ];
  const responses = {};
  for (const [version, url, totalField] of endpoints) {
    const startedAt = Date.now();
    let response;
    let requestFailed = false;
    try {
      response = await request(token, { url, method: 'GET', params: { ...params }, timeout: 7_000, retry: false, redirect: 'error' });
    } catch (error) {
      response = error?.response;
      requestFailed = true;
    }
    responses[version] = { url, requestFailed, elapsedMs: Date.now() - startedAt, ...summarize(response, token, totalField) };
  }
  return { ...identity, responses };
}

export async function compareGoogleReviews({ db, target, session, jwtSecret, encryptionKey, request = (token, options) => authorization(token).request(options) }) {
  const parsedTarget = parseTarget(target);
  const actor = principal(session, jwtSecret);
  if (!Buffer.isBuffer(encryptionKey) || encryptionKey.length !== 32) throw fail('invalid_encryption_key');
  const authorizedTargetRecord = await authorizedTarget(db, parsedTarget, actor, encryptionKey);
  return {
    comparedAt: new Date().toISOString(),
    target: await compareTarget(authorizedTargetRecord, request),
  };
}

function databaseNameFromUri(uri) {
  try {
    const pathname = new URL(uri).pathname.replace(/^\/+/, '');
    return decodeURIComponent(pathname);
  } catch {
    return '';
  }
}

async function main() {
  const [target, extra] = process.argv.slice(2);
  const uri = process.env.MONGODB_URI?.trim();
  const database = process.env.MONGODB_DB_NAME?.trim() || databaseNameFromUri(uri || '');
  const encodedKey = process.env.GOOGLE_TOKEN_ENCRYPTION_KEY?.trim() ?? '';
  const session = process.env.GOOGLE_REVIEWS_DIAGNOSTIC_SESSION?.trim() || process.env.GOOGLE_REVIEWS_DIAGNOSTIC_AFFECTED_SESSION?.trim();
  const encryptionKey = Buffer.from(encodedKey, 'base64');
  if (!target || extra !== undefined || !uri || !database || encryptionKey.toString('base64') !== encodedKey) {
    throw fail('missing_or_invalid_cli_configuration');
  }
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5_000, timeoutMS: 5_000, appName: 'reviews-read-only-diagnostic' });
  try {
    const result = await compareGoogleReviews({
      db: client.db(database), target, encryptionKey,
      jwtSecret: process.env.JWT_SECRET,
      session,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    await client.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    const code = error instanceof DiagnosticError ? error.diagnosticCode : 'diagnostic_failed';
    process.stderr.write(`${JSON.stringify({ error: code })}\n`);
    process.exitCode = 1;
  });
}
