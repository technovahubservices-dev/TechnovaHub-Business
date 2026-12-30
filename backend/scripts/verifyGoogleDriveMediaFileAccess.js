import dotenv from 'dotenv';
import { fileURLToPath, pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import { google } from 'googleapis';
import { GOOGLE_DRIVE_SCOPE } from '../services/googleOAuthClient.js';
import { decryptToken } from '../utils/tokenEncryption.js';

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)), quiet: true });

const { MongoClient, ObjectId } = mongoose.mongo;
const MEDIA_COLLECTION = 'googledrivemedias';
const CONNECTION_COLLECTION = 'googleconnections';
const METADATA_FIELDS = 'id,name,mimeType,size,trashed,parents';
const DEFAULT_EXPECTED_COUNT = 10;
const ID_PATTERN = /^[0-9a-f]{24}$/i;

export const VERIFICATION_RESULTS = Object.freeze([
  'accessible',
  'not_found',
  'forbidden',
  'trashed',
  'mime_mismatch',
  'token_expired',
  'error',
]);

function isValidId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function objectId(value, name) {
  if (!isValidId(value)) throw Object.assign(new Error(`A valid ${name} is required.`), { code: `invalid_${name.replaceAll('-', '_')}` });
  return new ObjectId(value);
}

function databaseNameFromUri(uri) {
  try {
    const pathname = new URL(uri).pathname.replace(/^\/+/, '');
    return decodeURIComponent(pathname);
  } catch {
    return '';
  }
}

function parseArgs(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith('--')) continue;
    const name = argument.slice(2);
    values[name] = argv[index + 1] && !argv[index + 1].startsWith('--') ? argv[++index] : true;
  }
  return values;
}

function encryptionKeyFrom(value) {
  const encoded = String(value || '').trim();
  const key = Buffer.from(encoded, 'base64');
  if (!encoded || key.length !== 32 || key.toString('base64') !== encoded) {
    throw Object.assign(new Error('GOOGLE_TOKEN_ENCRYPTION_KEY is invalid.'), { code: 'invalid_encryption_key' });
  }
  return key;
}

function safeStatus(error) {
  const value = Number(error?.response?.status ?? error?.status ?? error?.code);
  return Number.isInteger(value) ? value : null;
}

function normalizeMimeType(value) {
  const mimeType = String(value || '').trim().toLowerCase();
  return mimeType === 'image/jpg' ? 'image/jpeg' : mimeType;
}

function errorResult(error) {
  const status = safeStatus(error);
  if (status === 401) return 'token_expired';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  return 'error';
}

function driveForAccessToken(accessToken) {
  // Deliberately set only access_token. Omitting refresh_token prevents
  // googleapis from refreshing or persisting credentials during this check.
  const auth = new google.auth.OAuth2();
  auth.setCredentials({ access_token: accessToken });
  return google.drive({ version: 'v3', auth });
}

function connectionAccessState(connection, now) {
  if (!connection) return { error: 'replacement_connection_missing' };
  if (connection.disconnectPending) return { error: 'replacement_connection_disconnecting' };
  if (connection.reconnectRequired) return { error: 'replacement_connection_requires_reauthorization' };
  if (!connection.credentials?.access) return { error: 'replacement_access_credential_missing' };
  if (!(connection.credentials.expiresAt instanceof Date) || connection.credentials.expiresAt.getTime() <= now) {
    return { result: 'token_expired' };
  }
  if (!Array.isArray(connection.credentials.scopes) || !connection.credentials.scopes.includes(GOOGLE_DRIVE_SCOPE)) {
    return { error: 'replacement_drive_scope_missing' };
  }
  return { ready: true };
}

function classifyMetadata(media, metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return 'error';
  if (String(metadata.id || '') !== String(media.driveFileId)) return 'error';
  if (metadata.trashed === true) return 'trashed';

  const storedMimeType = normalizeMimeType(media.mimeType);
  const providerMimeType = normalizeMimeType(metadata.mimeType);
  if (!storedMimeType || !providerMimeType || storedMimeType !== providerMimeType) return 'mime_mismatch';
  if (typeof media.filename === 'string' && media.filename && metadata.name !== media.filename) return 'error';

  if (metadata.size !== undefined && metadata.size !== null) {
    const size = Number(metadata.size);
    if (!Number.isFinite(size) || size < 0) return 'error';
  }
  if (media.folderId) {
    if (!Array.isArray(metadata.parents) || !metadata.parents.some((parent) => String(parent) === String(media.folderId))) return 'error';
  }
  return 'accessible';
}

function emptyResults(media, result) {
  return media.map(({ _id }) => ({ mediaId: String(_id), result }));
}

function report({ workspaceId, media, results, mediaCount, expectedCount, stopped, preflight }) {
  return {
    diagnostic: 'google_drive_media_file_access_read_only',
    workspaceId: String(workspaceId),
    mediaCount,
    expectedCount,
    stopped,
    ...(preflight ? { preflight } : {}),
    results,
  };
}

/**
 * Verifies stored Drive file IDs with metadata-only GET requests.
 *
 * The database argument must be a native MongoDB database handle. No Mongoose
 * models are imported or initialized, and this function performs no writes.
 */
export async function verifyGoogleDriveMediaFileAccess({
  db,
  workspaceId,
  oldConnectionId,
  replacementConnectionId,
  encryptionKey,
  expectedCount = DEFAULT_EXPECTED_COUNT,
  driveFactory = driveForAccessToken,
  now = Date.now,
} = {}) {
  const workspace = objectId(workspaceId, 'workspace-id');
  const oldConnection = objectId(oldConnectionId, 'old-connection-id');
  const replacementConnection = objectId(replacementConnectionId, 'replacement-connection-id');
  if (!db?.collection) throw Object.assign(new Error('A connected MongoDB database is required.'), { code: 'database_required' });
  if (!Buffer.isBuffer(encryptionKey) || encryptionKey.length !== 32) throw Object.assign(new Error('A valid encryption key is required.'), { code: 'invalid_encryption_key' });

  const media = await db.collection(MEDIA_COLLECTION).find({
    workspace,
    googleConnection: oldConnection,
  }, {
    projection: { _id: 1, driveFileId: 1, filename: 1, mimeType: 1, folderId: 1 },
  }).sort({ _id: 1 }).toArray();

  if (media.length !== expectedCount) {
    return report({
      workspaceId,
      media,
      mediaCount: media.length,
      expectedCount,
      stopped: true,
      preflight: 'media_count_mismatch',
      results: emptyResults(media, 'error'),
    });
  }

  const connection = await db.collection(CONNECTION_COLLECTION).findOne({
    _id: replacementConnection,
    workspace,
  }, {
    projection: {
      user: 1,
      'credentials.access': 1,
      'credentials.expiresAt': 1,
      'credentials.scopes': 1,
      reconnectRequired: 1,
      disconnectPending: 1,
    },
  });
  const accessState = connectionAccessState(connection, now());
  if (accessState.result === 'token_expired') {
    return report({ workspaceId, media, mediaCount: media.length, expectedCount, stopped: true, preflight: accessState.result, results: emptyResults(media, accessState.result) });
  }
  if (accessState.error) {
    return report({ workspaceId, media, mediaCount: media.length, expectedCount, stopped: true, preflight: accessState.error, results: emptyResults(media, 'error') });
  }

  let accessToken;
  try {
    accessToken = decryptToken(connection.credentials.access, encryptionKey, `google:${String(connection.user)}:access`);
  } catch {
    return report({ workspaceId, media, mediaCount: media.length, expectedCount, stopped: true, preflight: 'access_token_decryption_failed', results: emptyResults(media, 'error') });
  }

  const drive = driveFactory(accessToken);
  const results = [];
  for (let index = 0; index < media.length; index += 1) {
    const item = media[index];
    if (!item.driveFileId || typeof item.driveFileId !== 'string') {
      results.push({ mediaId: String(item._id), result: 'error' });
      continue;
    }
    try {
      const response = await drive.files.get({ fileId: item.driveFileId, fields: METADATA_FIELDS });
      const metadata = response?.data ?? response;
      const result = classifyMetadata(item, metadata);
      results.push({ mediaId: String(item._id), result });
      if (result === 'token_expired') {
        results.push(...emptyResults(media.slice(index + 1), 'token_expired'));
        return report({ workspaceId, media, mediaCount: media.length, expectedCount, stopped: true, results });
      }
    } catch (error) {
      const result = errorResult(error);
      results.push({ mediaId: String(item._id), result });
      if (result === 'token_expired') {
        results.push(...emptyResults(media.slice(index + 1), 'token_expired'));
        return report({ workspaceId, media, mediaCount: media.length, expectedCount, stopped: true, results });
      }
    }
  }
  return report({ workspaceId, media, mediaCount: media.length, expectedCount, stopped: false, results });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const uri = process.env.MONGODB_URI?.trim();
  const database = process.env.MONGODB_DB_NAME?.trim() || databaseNameFromUri(uri || '');
  const expectedCount = args['expected-count'] === undefined ? DEFAULT_EXPECTED_COUNT : Number(args['expected-count']);
  if (!uri || !database || !Number.isSafeInteger(expectedCount) || expectedCount < 0) {
    throw Object.assign(new Error('Missing or invalid diagnostic configuration.'), { code: 'invalid_configuration' });
  }
  const encryptionKey = encryptionKeyFrom(process.env.GOOGLE_TOKEN_ENCRYPTION_KEY);
  const client = new MongoClient(uri, {
    serverSelectionTimeoutMS: 5_000,
    timeoutMS: 5_000,
    appName: 'google-drive-media-access-read-only',
  });
  try {
    await client.connect();
    const result = await verifyGoogleDriveMediaFileAccess({
      db: client.db(database),
      workspaceId: args['workspace-id'],
      oldConnectionId: args['old-connection-id'],
      replacementConnectionId: args['replacement-connection-id'],
      encryptionKey,
      expectedCount,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    await client.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${JSON.stringify({ error: error?.code || 'diagnostic_failed' })}\n`);
    process.exitCode = 1;
  });
}

