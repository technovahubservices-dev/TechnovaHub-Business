import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { disconnectDatabase, connectDatabase } from '../config/db.js';

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)), quiet: true });

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const CONNECTION_REFERENCE_COLLECTIONS = Object.freeze([
  'contentdrafts',
  'googlepostpublicationoperations',
  'googlepostonetimeschedules',
  'googlepostautomationsettings',
  'googlereviews',
  'reviewreplydrafts',
  'reviewsynchistories',
  'clientreports',
  'googleprofileonboardings',
  'googlepostpublishedemailnotifications',
  'automaticreviewpublishingoperations',
  'reviewprocessingclaims',
]);

const id = (value) => value == null ? null : String(value);
const sameId = (left, right) => left != null && right != null && String(left) === String(right);
const hasOwn = (record, field) => Object.prototype.hasOwnProperty.call(record, field);
const isObjectId = (value) => value instanceof mongoose.Types.ObjectId || (typeof value === 'string' && mongoose.isObjectIdOrHexString(value));
const asObjectId = (value) => value instanceof mongoose.Types.ObjectId ? value : new mongoose.Types.ObjectId(String(value));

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

function validObjectId(value) {
  return typeof value === 'string' && mongoose.isObjectIdOrHexString(value);
}

function connectionStatus(connection) {
  if (!connection) return 'missing';
  if (connection.disconnectPending) return 'disconnect_pending';
  if (connection.reconnectRequired) return 'reauthorization_required';
  if (!connection.credentials) return 'disconnected';
  return 'connected';
}

function credentialPresence(connection) {
  const credentials = connection?.credentials;
  const scopes = Array.isArray(credentials?.scopes) ? credentials.scopes : [];
  return {
    hasCredentials: Boolean(credentials),
    hasAccessCredential: Boolean(credentials?.access),
    hasRefreshCredential: Boolean(credentials?.refresh),
    hasDriveScope: scopes.includes(DRIVE_SCOPE),
  };
}

function safeError(error) {
  return String(error?.message || 'Diagnostic query failed')
    .replace(/mongodb(?:\+srv)?:\/\/[^\s]+/ig, '[mongodb-uri]')
    .replace(/bearer\s+[^\s]+/ig, 'Bearer [redacted]')
    .slice(0, 240);
}

async function readById(source, value, projection) {
  if (typeof source.findById === 'function') return source.findById(value).select(Object.keys(projection).join(' ')).lean();
  return source.findOne({ _id: asObjectId(value) }, { projection });
}

async function exists(source, filter) {
  if (typeof source.exists === 'function') return Boolean(await source.exists(filter));
  return Boolean(await source.findOne(filter, { projection: { _id: 1 } }));
}

async function readMany(source, filter, projection, limit = 100) {
  if (!source || typeof source.find !== 'function') return [];
  const query = source.find(filter, { projection });
  if (typeof query.toArray === 'function') return query.limit(limit).toArray();
  return query.select(Object.keys(projection).join(' ')).limit(limit).lean();
}

function connectionReport(connection, expectedUserId) {
  const workspaceFieldMissing = !hasOwn(connection, 'workspace');
  const workspaceExplicitlyNull = connection.workspace === null;
  return {
    connectionId: id(connection._id),
    ...(expectedUserId !== undefined ? { ownerId: id(connection.user) } : {}),
    workspaceId: id(connection.workspace),
    workspaceFieldMissing,
    workspaceExplicitlyNull,
    legacyResolutionCompatible: workspaceFieldMissing,
    status: connectionStatus(connection),
    credentialPresence: credentialPresence(connection),
  };
}

async function recoveryReport({ mediaSource, connectionSource, workspaceId, userId, missingConnectionId, db }) {
  const workspaceFilter = asObjectId(workspaceId);
  const connectionFilter = asObjectId(missingConnectionId);
  const workspaceConnections = await readMany(connectionSource, { workspace: workspaceFilter }, {
    _id: 1, user: 1, workspace: 1, credentials: 1, reconnectRequired: 1, disconnectPending: 1,
  });
  const legacyConnections = userId === undefined ? [] : await readMany(connectionSource, {
    user: asObjectId(userId),
    $or: [{ workspace: { $exists: false } }, { workspace: null }],
  }, {
    _id: 1, user: 1, workspace: 1, credentials: 1, reconnectRequired: 1, disconnectPending: 1,
  });
  const mediaReferences = await readMany(mediaSource, {
    workspace: workspaceFilter,
    googleConnection: connectionFilter,
  }, {
    _id: 1,
    workspace: 1,
    googleConnection: 1,
    driveFileId: 1,
    filename: 1,
    mimeType: 1,
    folderId: 1,
    batchId: 1,
    generationKey: 1,
    status: 1,
    source: 1,
    publicationId: 1,
    reviewedAt: 1,
    uploadedAt: 1,
  }, 1000);

  const applicationReferences = [];
  for (const collectionName of CONNECTION_REFERENCE_COLLECTIONS) {
    const source = db?.collection(collectionName);
    const rows = await readMany(source, {
      workspace: workspaceFilter,
      googleConnection: connectionFilter,
    }, { _id: 1 }, 100);
    if (rows.length) applicationReferences.push({
      collection: collectionName,
      count: rows.length,
      recordIds: rows.map((row) => id(row._id)),
    });
  }

  return {
    workspaceConnections: workspaceConnections.map((connection) => connectionReport(connection, userId)),
    legacyConnectionsForAuthenticatedUser: legacyConnections.map((connection) => connectionReport(connection, userId)),
    mediaUsingMissingConnection: {
      count: mediaReferences.length,
      records: mediaReferences.map((media) => ({
        mediaId: id(media._id),
        workspaceId: id(media.workspace),
        googleConnectionId: id(media.googleConnection),
        driveFileId: id(media.driveFileId),
        driveFileIdPresent: Boolean(media.driveFileId),
        filename: media.filename,
        mimeType: media.mimeType,
        folderId: media.folderId,
        batchId: media.batchId,
        generationKey: media.generationKey,
        status: media.status,
        source: media.source,
        publicationId: id(media.publicationId),
        reviewedAt: media.reviewedAt,
        uploadedAt: media.uploadedAt,
      })),
    },
    applicationReferencesUsingMissingConnection: applicationReferences,
  };
}

/**
 * Read-only diagnostic. It deliberately selects only connection ownership and
 * credential-presence fields; encrypted token values are never returned.
 */
export async function diagnoseGoogleDriveMediaPreview({
  mediaId,
  workspaceId,
  userId,
  mediaModel,
  connectionModel,
  auditModel,
  locationLinkModel,
} = {}) {
  if (!validObjectId(mediaId)) throw Object.assign(new Error('A valid --media-id is required.'), { code: 'invalid_media_id' });
  if (!validObjectId(workspaceId)) throw Object.assign(new Error('A valid --workspace-id is required.'), { code: 'invalid_workspace_id' });
  if (userId !== undefined && !validObjectId(userId)) throw Object.assign(new Error('If supplied, --user-id must be a valid ID.'), { code: 'invalid_user_id' });

  const mediaSource = mediaModel || mongoose.connection.db?.collection('googledrivemedias');
  const connectionSource = connectionModel || mongoose.connection.db?.collection('googleconnections');
  const auditSource = auditModel || mongoose.connection.db?.collection('auditevents');
  const locationLinkSource = locationLinkModel || mongoose.connection.db?.collection('googlelocationlinks');
  if (!mediaSource || !connectionSource) throw Object.assign(new Error('A connected MongoDB database is required.'), { code: 'database_required' });

  const media = await readById(mediaSource, mediaId, { _id: 1, workspace: 1, googleConnection: 1 });
  const result = {
    media: {
      id: mediaId,
      exists: Boolean(media),
      workspaceId: id(media?.workspace),
      workspaceMatchesExpected: media ? sameId(media.workspace, workspaceId) : null,
      googleConnectionReferenceId: id(media?.googleConnection),
    },
    connection: {
      exists: false,
      id: id(media?.googleConnection),
      legacyUnassigned: null,
      workspaceId: null,
      workspaceMatchesMedia: null,
      workspaceMatchesExpected: null,
      userMatchesExpected: userId === undefined ? null : false,
      status: 'missing',
      credentialPresence: {
        hasCredentials: false,
        hasAccessCredential: false,
        hasRefreshCredential: false,
        hasDriveScope: false,
      },
    },
    legacyReferenceCandidate: false,
    diagnostic: 'media_not_found',
  };

  if (!media) return result;
  if (!isObjectId(media.googleConnection)) {
    result.diagnostic = 'invalid_google_connection_reference';
    return result;
  }

  const connection = await readById(connectionSource, media.googleConnection, {
    _id: 1, user: 1, workspace: 1, credentials: 1, reconnectRequired: 1, disconnectPending: 1,
  });

  if (!connection) {
    // This is a read-only signal for an older record that may have stored a
    // user ObjectId in googleConnection instead of a GoogleConnection _id.
    result.legacyReferenceCandidate = await exists(connectionSource, {
      user: asObjectId(media.googleConnection),
      $or: [{ workspace: asObjectId(workspaceId) }, { workspace: { $exists: false } }],
    });
    result.diagnostic = result.legacyReferenceCandidate
      ? 'connection_reference_may_be_user_id'
      : 'connection_missing';
    result.recovery = await recoveryReport({ mediaSource, connectionSource, workspaceId, userId, missingConnectionId: media.googleConnection, db: mongoose.connection.db });
    if (auditSource) {
      const auditEvents = await readMany(auditSource, {
        workspace: asObjectId(workspaceId),
        resourceType: 'google_connection',
        resourceId: id(media.googleConnection),
      }, { _id: 1, action: 1, resourceId: 1, createdAt: 1 }, 50);
      result.recovery.auditEvents = auditEvents.map((event) => ({
        auditId: id(event._id),
        action: event.action,
        resourceId: event.resourceId,
        createdAt: event.createdAt,
      }));
    }
    if (locationLinkSource) {
      const links = await readMany(locationLinkSource, {
        workspace: asObjectId(workspaceId),
        googleConnection: asObjectId(media.googleConnection),
      }, { _id: 1, status: 1, accountResource: 1, locationResource: 1 }, 100);
      result.recovery.locationLinksUsingMissingConnection = links.map((link) => ({
        linkId: id(link._id),
        status: link.status,
        accountResource: link.accountResource,
        locationResource: link.locationResource,
      }));
    }
    result.recovery.driveAccessVerification = {
      verified: false,
      reason: 'Google Drive API access is not tested by this read-only diagnostic.',
    };
    return result;
  }

  const legacyUnassigned = !hasOwn(connection, 'workspace') || connection.workspace == null;
  const workspaceMatchesMedia = legacyUnassigned ? null : sameId(connection.workspace, media.workspace);
  const workspaceMatchesExpected = legacyUnassigned ? null : sameId(connection.workspace, workspaceId);
  const userMatchesExpected = userId === undefined ? null : sameId(connection.user, userId);
  const status = connectionStatus(connection);

  result.connection = {
    exists: true,
    id: id(connection._id),
    legacyUnassigned,
    workspaceId: id(connection.workspace),
    workspaceMatchesMedia,
    workspaceMatchesExpected,
    userMatchesExpected,
    status,
    credentialPresence: credentialPresence(connection),
  };

  if (workspaceMatchesExpected === false || workspaceMatchesMedia === false) result.diagnostic = 'connection_workspace_mismatch';
  else if (userMatchesExpected === false) result.diagnostic = 'connection_user_mismatch';
  else if (legacyUnassigned && userMatchesExpected !== true) result.diagnostic = 'legacy_connection_requires_user_check';
  else if (status !== 'connected') result.diagnostic = 'connection_not_connected';
  else if (!result.connection.credentialPresence.hasDriveScope) result.diagnostic = 'drive_scope_missing';
  else result.diagnostic = legacyUnassigned ? 'legacy_connection_owner_matches' : 'connection_owner_matches';

  return result;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = parseArgs(process.argv.slice(2));
  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) throw new Error('MONGODB_URI is required.');
  try {
    await connectDatabase(uri);
    const report = await diagnoseGoogleDriveMediaPreview({
      mediaId: args['media-id'],
      workspaceId: args['workspace-id'],
      ...(args['user-id'] ? { userId: args['user-id'] } : {}),
    });
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(JSON.stringify({ error: error?.code || 'diagnostic_failed', message: safeError(error) }));
    process.exitCode = 1;
  } finally {
    await disconnectDatabase().catch(() => {});
  }
}
