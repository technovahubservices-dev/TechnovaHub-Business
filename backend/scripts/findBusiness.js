import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import { connectDatabase, disconnectDatabase } from '../config/db.js';
import Business from '../models/Business.js';

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)), quiet: true });

let connected = false;
try {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not configured.');
  await connectDatabase(process.env.MONGODB_URI);
  connected = true;

  const businesses = await Business.find({})
    .select('_id owner')
    .lean();

  // Business is the workspace model in this application, so workspace maps
  // to the business document identifier without exposing unrelated fields.
  console.log(JSON.stringify(businesses.map(({ _id, owner }) => ({
    _id,
    workspace: _id,
    owner,
  }))));
} catch (error) {
  console.error('Business lookup failed', { name: error?.name, code: error?.code ?? 'lookup_failed' });
  process.exitCode = 1;
} finally {
  if (connected) {
    try { await disconnectDatabase(); } catch (error) {
      console.error('MongoDB disconnect failed', { name: error?.name });
      process.exitCode = 1;
    }
  }
}
