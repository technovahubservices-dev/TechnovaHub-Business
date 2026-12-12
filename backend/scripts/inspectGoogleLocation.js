import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import { verifyAccessToken } from '../config/jwt.js';
import { googleBusinessProfileClient } from '../services/googleBusinessProfileClient.js';
import { decryptToken } from '../utils/tokenEncryption.js';

const { MongoClient, ObjectId } = mongoose.mongo;
const idPattern = /^[0-9a-f]{24}$/i;
const googleIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
const maxPages = 20;

class DiagnosticError extends Error {
  constructor(code, details = {}) {
    super(code);
    this.diagnosticCode = code;
    this.details = details;
  }
}

const fail = (code, details) => { throw new DiagnosticError(code, details); };

export function parseTarget(value) {
  const [workspace, connectionId, accountId, locationId, extra] = String(value ?? '').split(',');
  if (!idPattern.test(workspace ?? '') || !idPattern.test(connectionId ?? '') ||
    !googleIdPattern.test(accountId ?? '') || !googleIdPattern.test(locationId ?? '') ||
    extra !== undefined || /\s/.test(String(value ?? ''))) {
    fail('invalid_target');
  }
  return { workspace, connectionId, accountId, locationId };
}

function operatorId(session, jwtSecret) {
  try {
    if (!session || !jwtSecret || Buffer.byteLength(jwtSecret) < 32) throw new Error('invalid session configuration');
    const payload = verifyAccessToken(session, { secret: jwtSecret });
    if (typeof payload.sub !== 'string' || !idPattern.test(payload.sub) || payload.sub.length !== 24) throw new Error('invalid subject');
    return new ObjectId(payload.sub);
  } catch {
    fail('invalid_operator_session');
  }
}

function addressLabel(address) {
  if (!address || typeof address !== 'object') return null;
  return [
    ...(Array.isArray(address.addressLines) ? address.addressLines : []),
    address.sublocality,
    address.locality,
    [address.administrativeArea, address.postalCode].filter(Boolean).join(' '),
    address.regionCode,
  ].filter((part) => typeof part === 'string' && part.trim()).join(', ') || null;
}

function responseShape(data) {
  const object = data !== null && typeof data === 'object' && !Array.isArray(data);
  return {
    responseType: data === null ? 'null' : Array.isArray(data) ? 'array' : typeof data,
    responseKeys: object ? Object.keys(data).slice(0, 32) : [],
    locationCount: Array.isArray(data?.locations) ? data.locations.length : null,
    hasNextPage: typeof data?.nextPageToken === 'string' && data.nextPageToken.length > 0,
  };
}

function safeProviderError(error) {
  const status = Number.isInteger(error?.response?.status) ? error.response.status : null;
  const providerCode = typeof error?.response?.data?.error?.status === 'string'
    ? error.response.data.error.status.slice(0, 80)
    : 'provider_error';
  const code = /^[A-Z][A-Z0-9_]{0,63}$/.test(providerCode) ? providerCode : 'provider_error';
  const message = status === 401 ? 'Google authentication failed.'
    : status === 403 ? 'Google denied access to the Business Profile directory.'
      : status === 429 ? 'Google request quota was exceeded.'
        : status >= 500 ? 'Google returned a temporary directory error.'
          : 'Google Business Profile directory request failed.';
  return { httpStatus: status, providerCode: code, message };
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
  if (!owner || !user || !membership) fail('workspace_access_denied');

  const link = await db.collection('googlelocationlinks').findOne({
    workspace, googleConnection: connectionId, accountResource, locationResource, status: 'linked',
  }, { projection: { _id: 1, accountResource: 1, locationResource: 1, status: 1 } });
  if (!link) fail('location_link_missing_or_mismatched', { accountResource, locationResource });

  const connection = await db.collection('googleconnections').findOne({
    _id: connectionId,
    workspace,
    user: actor,
    reconnectRequired: { $ne: true },
    disconnectPending: { $ne: true },
  }, { projection: { 'credentials.access': 1, 'credentials.expiresAt': 1 } });
  if (!connection?.credentials?.access) fail('connection_unavailable');
  if (!(connection.credentials.expiresAt instanceof Date) || connection.credentials.expiresAt.getTime() <= Date.now() + 30_000) {
    fail('fresh_access_token_required');
  }
  let token;
  try {
    token = decryptToken(connection.credentials.access, encryptionKey, `google:${actor}:access`);
  } catch {
    fail('access_token_decryption_failed');
  }
  return { ...target, accountResource, locationResource, token };
}

async function listLocations(token, accountId, profile = googleBusinessProfileClient) {
  const locations = [];
  const seenTokens = new Set();
  let pageToken;
  let pagesFetched = 0;
  let lastShape = null;
  for (let page = 0; page < maxPages; page += 1) {
    const data = await profile.locations(token, { pageSize: 100, ...(pageToken ? { pageToken } : {}) }, accountId);
    pagesFetched += 1;
    lastShape = responseShape(data);
    if (!data || typeof data !== 'object' || Array.isArray(data)) fail('unexpected_directory_response', lastShape);
    if (Array.isArray(data.locations)) locations.push(...data.locations);
    const next = typeof data.nextPageToken === 'string' && data.nextPageToken ? data.nextPageToken : null;
    if (!next || seenTokens.has(next)) break;
    seenTokens.add(next);
    pageToken = next;
  }
  return { locations, pagesFetched, lastShape };
}

function resultFor(target, listed) {
  const exact = listed.locations.find((location) => {
    const resource = typeof location?.name === 'string' ? location.name : '';
    return resource === target.locationResource || resource === `locations/${target.locationId}` || resource.endsWith(`/locations/${target.locationId}`);
  });
  const diagnostics = {
    pagesFetched: listed.pagesFetched,
    locationsReturned: listed.locations.length,
    responseShape: listed.lastShape,
  };
  if (!exact) return {
    matched: false,
    accessible: false,
    accountResource: target.accountResource,
    expectedLocationResource: target.locationResource,
    verificationStatus: null,
    verificationStatusAvailable: false,
    verificationStatusReason: 'The locations.list directory response does not include verification state.',
    diagnosticCode: 'location_not_found_in_account',
    diagnostics,
  };
  const providerResource = typeof exact.name === 'string' && exact.name.startsWith('accounts/')
    ? exact.name
    : target.locationResource;
  const providerLocationResource = typeof exact.name === 'string' ? exact.name : null;
  const accountMatches = providerLocationResource?.startsWith(`${target.accountResource}/locations/`)
    || providerLocationResource === `locations/${target.locationId}`;
  return {
    matched: accountMatches,
    accessible: accountMatches,
    businessName: typeof exact.title === 'string' ? exact.title : null,
    address: addressLabel(exact.storefrontAddress),
    locationResource: providerResource,
    providerLocationResource,
    accountResource: target.accountResource,
    expectedLocationResource: target.locationResource,
    accountLocationMatch: accountMatches && providerResource === target.locationResource,
    verificationStatus: null,
    verificationStatusAvailable: false,
    verificationStatusReason: 'The locations.list directory response does not include verification state.',
    diagnostics,
  };
}

export async function inspectGoogleLocation({ db, target, session, jwtSecret, encryptionKey, profile = googleBusinessProfileClient, now = Date.now() }) {
  const parsed = parseTarget(target);
  const actor = operatorId(session, jwtSecret);
  if (!Buffer.isBuffer(encryptionKey) || encryptionKey.length !== 32) fail('invalid_encryption_key');
  const authorized = await authorizedTarget(db, parsed, actor, encryptionKey);
  try {
    const listed = await listLocations(authorized.token, authorized.accountId, profile);
    return {
      inspectedAt: new Date(now).toISOString(),
      workspace: authorized.workspace,
      connection: authorized.connectionId,
      accountId: authorized.accountId,
      locationId: authorized.locationId,
      accountResource: authorized.accountResource,
      ...resultFor(authorized, listed),
    };
  } catch (error) {
    if (error instanceof DiagnosticError) throw error;
    const provider = safeProviderError(error);
    fail('google_directory_request_failed', provider);
  }
}

function databaseNameFromUri(uri) {
  try { return decodeURIComponent(new URL(uri).pathname.replace(/^\/+/, '')); } catch { return ''; }
}

async function main() {
  const [target, extra] = process.argv.slice(2);
  const uri = process.env.MONGODB_URI?.trim();
  const database = process.env.MONGODB_DB_NAME?.trim() || databaseNameFromUri(uri || '');
  const encodedKey = process.env.GOOGLE_TOKEN_ENCRYPTION_KEY?.trim() || '';
  const session = process.env.GOOGLE_LOCATION_DIAGNOSTIC_SESSION?.trim() || process.env.GOOGLE_REVIEWS_DIAGNOSTIC_SESSION?.trim();
  const encryptionKey = Buffer.from(encodedKey, 'base64');
  if (!target || extra !== undefined || !uri || !database || encryptionKey.toString('base64') !== encodedKey) throw new DiagnosticError('missing_or_invalid_cli_configuration');
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5_000, timeoutMS: 5_000, appName: 'google-location-read-only-diagnostic' });
  try {
    const result = await inspectGoogleLocation({ db: client.db(database), target, session, jwtSecret: process.env.JWT_SECRET, encryptionKey });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    await client.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    const payload = { error: error instanceof DiagnosticError ? error.diagnosticCode : 'diagnostic_failed' };
    if (error instanceof DiagnosticError && error.details && Object.keys(error.details).length) payload.details = error.details;
    process.stderr.write(`${JSON.stringify(payload)}\n`);
    process.exitCode = 1;
  });
}

