import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { fileURLToPath } from 'node:url';
import Business from '../models/Business.js';
import ChecklistItem from '../models/ChecklistItem.js';
import GoogleConnection from '../models/GoogleConnection.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import { backfillChecklistItems, previewChecklistBackfill } from '../services/checklistService.js';

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)), quiet: true });

const dryRun = !process.argv.includes('--confirm');
const mongoUri = process.env.MONGODB_URI?.trim();
if (!mongoUri) throw new Error('MONGODB_URI is required.');

async function run() {
  if (dryRun) {
    const result = await previewChecklistBackfill({ workspaceModel: Business, model: ChecklistItem, linkModel: GoogleLocationLink, connectionModel: GoogleConnection });
    console.log(JSON.stringify({ dryRun: true, ...result, message: 'No records were written. Re-run with --confirm to upsert missing checklist keys.' }, null, 2));
    return;
  }
  const result = await backfillChecklistItems({ workspaceModel: Business, model: ChecklistItem, linkModel: GoogleLocationLink, connectionModel: GoogleConnection });
  console.log(JSON.stringify({ dryRun: false, ...result }, null, 2));
}

try {
  await mongoose.connect(mongoUri, { bufferCommands: false, serverSelectionTimeoutMS: 5000 });
  await run();
} catch (error) {
  console.error(JSON.stringify({ error: error.name, message: error.message }, null, 2));
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
