import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { fileURLToPath } from 'node:url';
import ClientReport from '../models/ClientReport.js';
import { connectDatabase, disconnectDatabase } from '../config/db.js';

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)), quiet: true });

export const OLD_INDEX = 'workspace_1_month_1';
export const NEW_INDEX = 'workspace_1_month_1_locationId_1';

const id = (value) => String(value);

export async function migrateClientReportIndexes({ collection = ClientReport.collection, dryRun = true } = {}) {
  const records = await collection.find({}, { projection: { _id: 1, workspace: 1, month: 1, locationId: 1 } }).toArray();
  const groups = new Map();
  const legacyRecords = [];
  const conflicts = [];
  for (const record of records) {
    const key = `${id(record.workspace)}:${record.month}:${record.locationId == null || record.locationId === '' ? '<legacy>' : id(record.locationId)}`;
    const list = groups.get(key) || [];
    list.push(record);
    groups.set(key, list);
    if (record.locationId == null || record.locationId === '') legacyRecords.push(id(record._id));
  }
  for (const [key, list] of groups) if (list.length > 1) conflicts.push({ key, recordIds: list.map((record) => id(record._id)) });
  const result = { dryRun, scanned: records.length, legacyRecords, conflicts, createdIndex: false, droppedOldIndex: false, blocked: false };
  if (conflicts.length) {
    result.blocked = true;
    result.reason = 'duplicate_workspace_month_location';
    return result;
  }
  const existing = typeof collection.indexes === 'function' ? await collection.indexes() : [];
  const newIndex = existing.find((index) => index.name === NEW_INDEX || (index.key?.workspace === 1 && index.key?.month === 1 && index.key?.locationId === 1));
  const oldIndex = existing.find((index) => index.name === OLD_INDEX || (index.key?.workspace === 1 && index.key?.month === 1 && !('locationId' in index.key)));
  const hasNew = Boolean(newIndex);
  const hasOld = Boolean(oldIndex);
  result.indexes = { newPresent: hasNew, oldPresent: hasOld, oldIndexName: oldIndex?.name ?? null };
  if (!hasNew && !dryRun) {
    await collection.createIndex({ workspace: 1, month: 1, locationId: 1 }, { unique: true, name: NEW_INDEX });
    result.createdIndex = true;
  } else result.createdIndex = hasNew;
  if (dryRun) {
    result.wouldDrop = hasOld ? oldIndex.name : null;
    result.action = hasOld ? (hasNew ? 'would_drop_old_index' : 'would_create_new_index_then_drop_old') : (hasNew ? 'already_migrated' : 'would_create_new_index');
    return result;
  }
  if (hasOld) {
    await collection.dropIndex(oldIndex.name);
    result.droppedOldIndex = true;
  }
  result.action = 'migrated';
  return result;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dryRun = !process.argv.includes('--confirm');
  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) throw new Error('MONGODB_URI is required.');
  try {
    await connectDatabase(uri);
    const result = await migrateClientReportIndexes({ dryRun });
    console.log(JSON.stringify(result, null, 2));
    if (result.blocked) process.exitCode = 2;
    else if (dryRun) console.log('DRY RUN: no indexes were changed. Re-run with --confirm only after reviewing this report.');
  } catch (error) {
    console.error(JSON.stringify({ blocked: true, reason: 'index_migration_failed', error: { name: error.name, message: error.message } }, null, 2));
    process.exitCode = 1;
  } finally {
    await disconnectDatabase().catch(() => {});
  }
}
