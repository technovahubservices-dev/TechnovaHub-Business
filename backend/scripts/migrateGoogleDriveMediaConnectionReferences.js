import dotenv from 'dotenv';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import mongoose from 'mongoose';

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)), quiet: true });

const { MongoClient, ObjectId } = mongoose.mongo;
const MEDIA_COLLECTION = 'googledrivemedias';
const CONNECTION_COLLECTION = 'googleconnections';
const DEFAULT_TOTAL_COUNT = 10;
const DEFAULT_ACCESSIBLE_COUNT = 9;
const DEFAULT_NOT_FOUND_COUNT = 1;
const ID_PATTERN = /^[0-9a-f]{24}$/i;
export const APPLY_CONFIRMATION = 'GOOGLE_DRIVE_MEDIA_CONNECTIONS';

const SAFE_MEDIA_FIELDS = Object.freeze([
  'folderId',
  'driveFileId',
  'batchId',
  'generationKey',
  'filename',
  'mimeType',
  'source',
  'status',
  'reviewedBy',
  'reviewedAt',
  'rejectionReason',
  'publicationId',
  'reservedAt',
  'publishedAt',
  'deletedAt',
  'deletionError',
  'uploadedAt',
  'createdAt',
  'updatedAt',
]);

export class MigrationPlanningError extends Error {
  constructor(code, details = {}) {
    super(code);
    this.name = 'MigrationPlanningError';
    this.code = code;
    this.details = details;
  }
}

function validId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function asObjectId(value, name) {
  if (!validId(value)) throw new MigrationPlanningError(`invalid_${name.replaceAll('-', '_')}`);
  return new ObjectId(value);
}

function stringId(value) {
  return value == null ? null : String(value);
}

function sameId(left, right) {
  return left != null && right != null && String(left) === String(right);
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function serializeValue(value) {
  if (value instanceof ObjectId) return String(value);
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `[buffer:${value.length}]`;
  if (Array.isArray(value)) return value.map(serializeValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, serializeValue(value[key])]));
  }
  return value;
}

function recordDigest(record) {
  return createHash('sha256').update(JSON.stringify(serializeValue(record))).digest('hex');
}

function safeMediaMetadata(record) {
  return Object.fromEntries(SAFE_MEDIA_FIELDS
    .filter((field) => hasOwn(record, field) && record[field] !== undefined)
    .map((field) => [field, serializeValue(record[field])]));
}

function parseVerificationReport(report, { workspaceId, totalCount, accessibleCount, notFoundCount }) {
  if (!report || typeof report !== 'object') throw new MigrationPlanningError('verification_report_invalid');
  if (String(report.workspaceId) !== String(workspaceId)) throw new MigrationPlanningError('verification_workspace_mismatch');
  if (report.stopped !== false) throw new MigrationPlanningError('verification_incomplete');
  if (report.mediaCount !== totalCount || report.expectedCount !== totalCount) {
    throw new MigrationPlanningError('verification_count_mismatch', { expected: totalCount, actual: report.mediaCount });
  }
  if (!Array.isArray(report.results) || report.results.length !== totalCount) {
    throw new MigrationPlanningError('verification_results_count_mismatch', { expected: totalCount, actual: report.results?.length ?? null });
  }

  const seen = new Set();
  const accessible = [];
  let notFound = 0;
  for (const item of report.results) {
    if (!validId(item?.mediaId) || seen.has(item.mediaId)) throw new MigrationPlanningError('verification_media_id_invalid_or_duplicate');
    seen.add(item.mediaId);
    if (item.result === 'accessible') accessible.push(item.mediaId);
    else if (item.result === 'not_found') notFound += 1;
    else throw new MigrationPlanningError('verification_contains_non_migratable_result');
  }
  if (accessible.length !== accessibleCount || notFound !== notFoundCount) {
    throw new MigrationPlanningError('verification_result_count_mismatch', {
      expectedAccessible: accessibleCount,
      actualAccessible: accessible.length,
      expectedNotFound: notFoundCount,
      actualNotFound: notFound,
    });
  }
  return { accessibleIds: accessible, verifiedIds: [...seen] };
}

async function findOne(collection, filter, options) {
  return collection.findOne(filter, options);
}

function connectionState(connection, hasCredentials) {
  const connected = Boolean(
    connection
      && !connection.reconnectRequired
      && !connection.disconnectPending
      && hasCredentials,
  );
  return {
    connected,
    hasCredentials: Boolean(hasCredentials),
  };
}

function publicRecord(record, googleConnectionId) {
  const proposed = { ...record, googleConnection: new ObjectId(googleConnectionId) };
  return {
    mediaId: stringId(record._id),
    googleConnectionId,
    metadata: safeMediaMetadata(record),
    recordDigest: recordDigest(record),
    proposedMetadata: safeMediaMetadata(proposed),
    proposedRecordDigest: recordDigest(proposed),
  };
}

function migrationFilter(mediaId, workspaceId, connectionId) {
  return { _id: mediaId, workspace: workspaceId, googleConnection: connectionId };
}

async function loadReplacementConnection(connections, replacementConnection, workspace, session) {
  const sessionOption = session ? { session } : {};
  const connection = await findOne(connections, { _id: replacementConnection, workspace }, {
    projection: {
      _id: 1,
      workspace: 1,
      reconnectRequired: 1,
      disconnectPending: 1,
    },
    ...sessionOption,
  });
  if (!connection) throw new MigrationPlanningError('replacement_connection_missing');
  if (!sameId(connection.workspace, workspace)) throw new MigrationPlanningError('replacement_connection_workspace_mismatch');
  const credentials = await findOne(connections, {
    _id: replacementConnection,
    workspace,
    credentials: { $exists: true },
  }, { projection: { _id: 1 }, ...sessionOption });
  const state = connectionState(connection, Boolean(credentials));
  if (!state.connected) throw new MigrationPlanningError('replacement_connection_not_connected', state);
  return { connection, state };
}

async function loadCandidateRecords({ media, accessibleIds, workspace, oldConnection, replacementConnection, session }) {
  const sessionOption = session ? { session } : {};
  const candidateRecords = [];
  for (const mediaId of accessibleIds) {
    const record = await findOne(media, migrationFilter(new ObjectId(mediaId), workspace, oldConnection), sessionOption);
    if (!record) {
      const current = await findOne(media, { _id: new ObjectId(mediaId) }, {
        projection: { workspace: 1, googleConnection: 1 },
        ...sessionOption,
      });
      if (current && !sameId(current.workspace, workspace)) throw new MigrationPlanningError('media_wrong_workspace', { mediaId });
      if (current && sameId(current.googleConnection, replacementConnection)) throw new MigrationPlanningError('media_already_migrated', { mediaId });
      throw new MigrationPlanningError('media_strict_filter_mismatch', { mediaId });
    }
    candidateRecords.push(record);
  }
  return candidateRecords;
}

async function validateReferenceCounts({ media, verifiedIds, totalCount, accessibleCount, candidateRecords, workspace, oldConnection, session }) {
  const sessionOption = session ? { session } : {};
  const oldReferences = await media.find({ workspace, googleConnection: oldConnection }, {
    projection: { _id: 1 },
    ...sessionOption,
  }).toArray();
  if (oldReferences.length !== totalCount) {
    throw new MigrationPlanningError('unexpected_record_count', { expected: totalCount, actual: oldReferences.length });
  }
  const oldReferenceIds = new Set(oldReferences.map((record) => stringId(record._id)));
  const missingFromDatabase = verifiedIds.filter((mediaId) => !oldReferenceIds.has(mediaId));
  if (missingFromDatabase.length) throw new MigrationPlanningError('verification_record_set_changed', { count: missingFromDatabase.length });
  if (candidateRecords.length !== accessibleCount) throw new MigrationPlanningError('candidate_count_mismatch', { expected: accessibleCount, actual: candidateRecords.length });
  return oldReferences;
}

function buildManifests(candidateRecords, oldConnectionId, replacementConnectionId) {
  const before = candidateRecords.map((record) => publicRecord(record, oldConnectionId));
  const after = candidateRecords.map((record) => {
    const proposed = { ...record, googleConnection: new ObjectId(replacementConnectionId) };
    return {
      mediaId: stringId(record._id),
      googleConnectionId: replacementConnectionId,
      metadata: safeMediaMetadata(proposed),
      recordDigest: recordDigest(proposed),
    };
  });
  const rollbackManifest = candidateRecords.map((record) => ({
    mediaId: stringId(record._id),
    filter: migrationFilter(stringId(record._id), record.workspace, replacementConnectionId),
    restore: { googleConnection: oldConnectionId },
  }));
  return { before, after, rollbackManifest };
}

function preservedRecordDigest(record) {
  const copy = { ...record };
  delete copy.googleConnection;
  return recordDigest(copy);
}

/**
 * Builds a production-safe dry-run plan. This function deliberately contains
 * no MongoDB write operation. The future apply path must use each manifest
 * filter as an optimistic concurrency predicate.
 */
export async function planGoogleDriveMediaConnectionMigration({
  db,
  verificationReport,
  workspaceId,
  oldConnectionId,
  replacementConnectionId,
  totalCount = DEFAULT_TOTAL_COUNT,
  accessibleCount = DEFAULT_ACCESSIBLE_COUNT,
  notFoundCount = DEFAULT_NOT_FOUND_COUNT,
} = {}) {
  const workspace = asObjectId(workspaceId, 'workspace-id');
  const oldConnection = asObjectId(oldConnectionId, 'old-connection-id');
  const replacementConnection = asObjectId(replacementConnectionId, 'replacement-connection-id');
  if (!db?.collection) throw new MigrationPlanningError('database_required');
  const verification = parseVerificationReport(verificationReport, { workspaceId, totalCount, accessibleCount, notFoundCount });
  const media = db.collection(MEDIA_COLLECTION);
  const connections = db.collection(CONNECTION_COLLECTION);

  const { state } = await loadReplacementConnection(connections, replacementConnection, workspace);
  const candidateRecords = await loadCandidateRecords({ media, accessibleIds: verification.accessibleIds, workspace, oldConnection, replacementConnection });
  const oldReferences = await validateReferenceCounts({ media, verifiedIds: verification.verifiedIds, totalCount, accessibleCount, candidateRecords, workspace, oldConnection });
  const { before, after, rollbackManifest } = buildManifests(candidateRecords, oldConnectionId, replacementConnectionId);

  return {
    diagnostic: 'google_drive_media_connection_reference_migration',
    mode: 'dry-run',
    applyEnabled: false,
    workspaceId,
    oldConnectionId,
    replacementConnectionId,
    replacementConnection: { connectionId: replacementConnectionId, workspaceId, ...state },
    verification: {
      totalCount,
      accessibleCount,
      excludedNotFoundCount: notFoundCount,
      accessibleMediaIds: verification.accessibleIds,
    },
    counts: {
      databaseOldReferences: oldReferences.length,
      selectedForMigration: candidateRecords.length,
      excludedNotFound: notFoundCount,
    },
    concurrency: {
      perRecordPredicate: 'exact _id + workspace + old googleConnection',
      abortOnUnexpectedCount: true,
      updateManyUsed: false,
    },
    before,
    after,
    rollbackManifest,
    nextStep: 'Review this manifest and obtain separate approval before enabling database updates.',
  };
}

/**
 * Applies the already verified nine-record plan inside a transaction. The
 * transaction re-runs the connection and record checks immediately before
 * each update and aborts on any concurrent change. No other collection is
 * written and no updateMany operation is used.
 */
export async function applyGoogleDriveMediaConnectionMigration({
  client,
  db,
  verificationReport,
  workspaceId,
  oldConnectionId,
  replacementConnectionId,
  totalCount = DEFAULT_TOTAL_COUNT,
  accessibleCount = DEFAULT_ACCESSIBLE_COUNT,
  notFoundCount = DEFAULT_NOT_FOUND_COUNT,
} = {}) {
  if (!client || typeof client.startSession !== 'function') throw new MigrationPlanningError('transaction_required');
  const planned = await planGoogleDriveMediaConnectionMigration({
    db,
    verificationReport,
    workspaceId,
    oldConnectionId,
    replacementConnectionId,
    totalCount,
    accessibleCount,
    notFoundCount,
  });
  const workspace = asObjectId(workspaceId, 'workspace-id');
  const oldConnection = asObjectId(oldConnectionId, 'old-connection-id');
  const replacementConnection = asObjectId(replacementConnectionId, 'replacement-connection-id');
  const verification = parseVerificationReport(verificationReport, { workspaceId, totalCount, accessibleCount, notFoundCount });
  const media = db.collection(MEDIA_COLLECTION);
  const connections = db.collection(CONNECTION_COLLECTION);
  const session = client.startSession();
  let applied;
  try {
    await session.withTransaction(async () => {
      const { state } = await loadReplacementConnection(connections, replacementConnection, workspace, session);
      const candidateRecords = await loadCandidateRecords({ media, accessibleIds: verification.accessibleIds, workspace, oldConnection, replacementConnection, session });
      await validateReferenceCounts({ media, verifiedIds: verification.verifiedIds, totalCount, accessibleCount, candidateRecords, workspace, oldConnection, session });
      const before = candidateRecords.map((record) => publicRecord(record, oldConnectionId));

      for (const record of candidateRecords) {
        const filter = migrationFilter(record._id, workspace, oldConnection);
        const result = await media.updateOne(filter, { $set: { googleConnection: replacementConnection } }, { session });
        if (result?.matchedCount !== 1 || result?.modifiedCount !== 1) {
          throw new MigrationPlanningError('concurrent_modification', { mediaId: stringId(record._id) });
        }
      }

      const afterRecords = [];
      for (const record of candidateRecords) {
        const after = await findOne(media, migrationFilter(record._id, workspace, replacementConnection), { session });
        if (!after) throw new MigrationPlanningError('post_update_record_missing', { mediaId: stringId(record._id) });
        if (preservedRecordDigest(after) !== preservedRecordDigest(record)) {
          throw new MigrationPlanningError('preserved_field_changed', { mediaId: stringId(record._id) });
        }
        afterRecords.push(after);
      }
      const manifests = buildManifests(afterRecords, oldConnectionId, replacementConnectionId);
      applied = {
        ...planned,
        mode: 'applied',
        applyEnabled: true,
        replacementConnection: { connectionId: replacementConnectionId, workspaceId, ...state },
        before,
        after: manifests.after,
        rollbackManifest: manifests.rollbackManifest,
        result: { updatedCount: afterRecords.length, excludedNotFoundCount: notFoundCount },
      };
    });
  } finally {
    await session.endSession();
  }
  return applied;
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

function databaseNameFromUri(uri) {
  try {
    return decodeURIComponent(new URL(uri).pathname.replace(/^\/+/, ''));
  } catch {
    return '';
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.confirm) throw new MigrationPlanningError('unsupported_confirmation_flag');
  const apply = args.apply === true;
  if (apply && args['confirm-production'] !== APPLY_CONFIRMATION) throw new MigrationPlanningError('apply_confirmation_required');
  const uri = process.env.MONGODB_URI?.trim();
  const database = process.env.MONGODB_DB_NAME?.trim() || databaseNameFromUri(uri || '');
  if (!uri || !database || !args['verification-report']) throw new MigrationPlanningError('missing_migration_configuration');
  let verificationReport;
  try {
    verificationReport = JSON.parse(await readFile(args['verification-report'], 'utf8'));
  } catch {
    throw new MigrationPlanningError('verification_report_unreadable');
  }

  const client = new MongoClient(uri, {
    serverSelectionTimeoutMS: 5_000,
    timeoutMS: 5_000,
    appName: 'google-drive-media-connection-migration-dry-run',
  });
  try {
    await client.connect();
    const common = {
      db: client.db(database),
      verificationReport,
      workspaceId: args['workspace-id'],
      oldConnectionId: args['old-connection-id'],
      replacementConnectionId: args['replacement-connection-id'],
    };
    const result = apply
      ? await applyGoogleDriveMediaConnectionMigration({ ...common, client })
      : await planGoogleDriveMediaConnectionMigration(common);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    await client.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${JSON.stringify({ blocked: true, reason: error?.code || 'migration_dry_run_failed', details: error?.details || {} })}\n`);
    process.exitCode = 2;
  });
}

