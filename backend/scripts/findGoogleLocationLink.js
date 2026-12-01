import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import { connectDatabase, disconnectDatabase } from '../config/db.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)), quiet: true });

const workspace = '6b08339d82323a1511891929';
const googleConnection = '6b0833a98c5956193c652ded';
let connected = false;

try {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not configured.');
  await connectDatabase(process.env.MONGODB_URI);
  connected = true;

  const links = await GoogleLocationLink.find({ workspace, googleConnection })
    .select('_id workspace googleConnection accountResource locationResource businessId')
    .lean();

  console.log(JSON.stringify(links.map((link) => {
    const accountId = /^accounts\/([^/]+)$/.exec(link.accountResource)?.[1] ?? null;
    const locationId = /^accounts\/[^/]+\/locations\/([^/]+)$/.exec(link.locationResource)?.[1] ?? null;
    return {
      _id: link._id,
      workspace: link.workspace,
      googleConnection: link.googleConnection,
      accountId,
      locationId,
      ...(Object.prototype.hasOwnProperty.call(link, 'businessId') ? { businessId: link.businessId } : {}),
    };
  })));
} catch (error) {
  console.error('Google location link lookup failed', { name: error?.name, code: error?.code ?? 'lookup_failed' });
  process.exitCode = 1;
} finally {
  if (connected) {
    try { await disconnectDatabase(); } catch (error) {
      console.error('MongoDB disconnect failed', { name: error?.name });
      process.exitCode = 1;
    }
  }
}
