const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '.env'), override: false, quiet: true });
const mongoose = require('mongoose');

const WORKSPACE_ID = '6b22797aab001075b8fd8de8';
const EXPECTED_WEEK_KEY = '2026-W53';
const CONFIRM_FLAG = '--confirm-reset';
const TEXT_FIELDS_TO_UNSET = { textStartedAt: '', textCompletedAt: '', textLeaseUntil: '', lastError: '', geminiResponse: '' };
const IMAGE_PROJECTION = { imageState: 1, imageAttempts: 1, imageStartedAt: 1, imageCompletedAt: 1, imageLeaseUntil: 1, media: 1 };

function isoWeekKey(date) {
  const value = new Date(date);
  const day = (value.getUTCDay() + 6) % 7;
  value.setUTCDate(value.getUTCDate() - day + 3);
  const firstThursday = new Date(Date.UTC(value.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round((value - firstThursday) / 604800000);
  return `${value.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

function objectId(value, label) {
  if (!mongoose.isObjectIdOrHexString(value)) throw new Error(`${label} is invalid.`);
  return new mongoose.Types.ObjectId(value);
}

function sanitizedError(error) {
  return String(error?.message || 'Maintenance script failed')
    .replace(/mongodb(?:\+srv)?:\/\/[^\s]+/ig, '[connection-redacted]')
    .replace(/(?:bearer\s+|password|token|secret|api[_-]?key)[=:]?[^\s]+/ig, '[redacted]')
    .slice(0, 300);
}

function sanitizedState(record) {
  return { recordId: String(record._id), workspaceId: String(record.workspace), weekKey: record.weekKey, textState: record.textState, textAttempts: record.textAttempts, lastError: record.lastError, imageState: record.imageState, imageAttempts: record.imageAttempts };
}

function imageSnapshot(record) {
  return JSON.stringify({
    imageState: record.imageState ?? null,
    imageAttempts: record.imageAttempts ?? null,
    imageStartedAt: record.imageStartedAt ? new Date(record.imageStartedAt).toISOString() : null,
    imageCompletedAt: record.imageCompletedAt ? new Date(record.imageCompletedAt).toISOString() : null,
    imageLeaseUntil: record.imageLeaseUntil ? new Date(record.imageLeaseUntil).toISOString() : null,
    media: record.media ? String(record.media) : null,
  });
}

async function findExactlyOne(collection, filter) {
  const rows = await collection.find(filter).project({ ...IMAGE_PROJECTION, workspace: 1, weekKey: 1, textState: 1, textAttempts: 1, lastError: 1 }).limit(2).toArray();
  if (rows.length !== 1) throw new Error(`Weekly generation record expected exactly one record; found ${rows.length}.`);
  return rows[0];
}

async function main() {
  const uri = String(process.env.MONGODB_URI || '').trim();
  if (!uri) throw new Error('MONGODB_URI is required in the Render environment.');
  const workspace = objectId(WORKSPACE_ID, 'Workspace ID');
  const confirm = process.argv.slice(2).length === 1 && process.argv[2] === CONFIRM_FLAG;
  const currentWeekKey = isoWeekKey(new Date());
  if (currentWeekKey !== EXPECTED_WEEK_KEY) throw new Error(`Current ISO week is ${currentWeekKey}; expected ${EXPECTED_WEEK_KEY}. Nothing changed.`);

  await mongoose.connect(uri, { bufferCommands: false, serverSelectionTimeoutMS: 10_000, connectTimeoutMS: 10_000, socketTimeoutMS: 45_000, appName: 'technovahub-weekly-gemini-maintenance' });
  const db = mongoose.connection.db;
  const business = await db.collection('businesses').findOne({ _id: workspace }, { projection: { _id: 1 } });
  if (!business) throw new Error(`Workspace ${WORKSPACE_ID} was not found. Nothing changed.`);

  const settingsRows = await db.collection('googlepostautomationsettings').find(
    { workspace, googleConnection: { $exists: true, $ne: null } },
    { projection: { _id: 1, workspace: 1, googleConnection: 1, postMode: 1, automaticPostsEnabled: 1, consentStatus: 1 } },
  ).limit(2).toArray();
  if (settingsRows.length !== 1) throw new Error(`Google Post automation settings expected exactly one connected record; found ${settingsRows.length}. Nothing changed.`);
  const settings = settingsRows[0];

  const connection = await db.collection('googleconnections').findOne(
    { _id: settings.googleConnection, workspace },
    { projection: { _id: 1, workspace: 1, user: 1, credentials: 1, reconnectRequired: 1, disconnectPending: 1 } },
  );
  if (!connection) throw new Error('The configured Google connection is missing or not owned by this workspace. Nothing changed.');
  if (connection.reconnectRequired === true || connection.disconnectPending === true) throw new Error('The configured Google connection is not connected. Nothing changed.');
  if (!connection.credentials?.access || !connection.credentials?.refresh) throw new Error('The configured Google connection has incomplete credentials. Nothing changed.');

  const weekly = db.collection('googlepostweeklygenerations');
  const record = await findExactlyOne(weekly, { workspace, weekKey: EXPECTED_WEEK_KEY });
  if (record.textState !== 'UNCERTAIN' || record.textAttempts !== 1 || record.lastError !== 'gemini_unavailable') throw new Error('Weekly Gemini state does not exactly match the approved reset condition. Nothing changed.');
  const beforeImage = imageSnapshot(record);

  console.log(JSON.stringify({ mode: confirm ? 'confirmed' : 'dry-run', workspaceId: WORKSPACE_ID, weekKey: EXPECTED_WEEK_KEY, googleConnectionId: String(settings.googleConnection), weeklyRecord: sanitizedState(record) }));
  if (!confirm) { console.log('Dry run only. Re-run with --confirm-reset to apply the guarded text-only reset.'); return; }

  const result = await weekly.updateOne(
    { _id: record._id, workspace, weekKey: EXPECTED_WEEK_KEY, textState: 'UNCERTAIN', textAttempts: 1, lastError: 'gemini_unavailable' },
    { $set: { textState: 'NOT_STARTED', textAttempts: 0 }, $unset: TEXT_FIELDS_TO_UNSET },
  );
  if (result.matchedCount !== 1 || result.modifiedCount !== 1) throw new Error(`Optimistic reset matched ${result.matchedCount} and modified ${result.modifiedCount} records; expected exactly one.`);

  const after = await weekly.findOne({ _id: record._id, workspace, weekKey: EXPECTED_WEEK_KEY });
  if (!after || after.textState !== 'NOT_STARTED' || after.textAttempts !== 0 || after.lastError !== undefined || imageSnapshot(after) !== beforeImage) throw new Error('Post-reset verification failed; image fields or text state did not match the expected result.');
  console.log(JSON.stringify({ mode: 'applied', before: sanitizedState(record), after: sanitizedState(after), imagePreserved: true }));
}

main().catch((error) => { console.error(sanitizedError(error)); process.exitCode = 1; }).finally(async () => { await mongoose.disconnect().catch(() => {}); });
