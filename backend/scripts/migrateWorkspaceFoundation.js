import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { fileURLToPath } from 'node:url';
import Business from '../models/Business.js';
import GoogleConnection from '../models/GoogleConnection.js';
import WorkspaceMembership from '../models/WorkspaceMembership.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)), quiet: true });
const dryRun = !process.argv.includes('--confirm');
const mongoUri = process.env.MONGODB_URI?.trim();
if (!mongoUri) throw new Error('MONGODB_URI is required.');

const report = { dryRun, businesses: 0, ownerMemberships: 0, teamMemberships: 0, connectionsAssociated: 0, targetsMigrated: 0, duplicates: 0, conflicts: [], failures: [] };
const id = (v) => String(v);
async function migrate() {
  const businesses = await Business.find({}).select('+googlePostTargets').lean();
  report.businesses = businesses.length;
  for (const business of businesses) {
    const workspace = business._id;
    const owner = await WorkspaceMembership.exists({ workspace, user: business.owner });
    if (!owner) {
      report.ownerMemberships++;
      if (!dryRun) await WorkspaceMembership.create({ workspace, user: business.owner, role: 'business_owner', status: 'active' });
    }
    for (const member of business.members ?? []) {
      const exists = await WorkspaceMembership.exists({ workspace, user: member.user });
      if (!exists) {
        report.teamMemberships++;
        if (!dryRun) await WorkspaceMembership.create({ workspace, user: member.user, role: 'team_member', status: 'active' });
      } else report.duplicates++;
    }
    const connections = await GoogleConnection.find({ user: { $in: [business.owner, ...(business.members ?? []).map((m) => m.user)] } }).select('_id user workspace').lean();
    for (const connection of connections) {
      if (connection.workspace && id(connection.workspace) !== id(workspace)) {
        report.conflicts.push({ type: 'connection_workspace_conflict', connection: id(connection._id), workspace: id(workspace) });
        continue;
      }
      if (!connection.workspace) {
        report.connectionsAssociated++;
        if (!dryRun) await GoogleConnection.updateOne({ _id: connection._id, workspace: { $exists: false } }, { $set: { workspace } });
      }
      for (const target of business.googlePostTargets ?? []) {
        const accountResource = `accounts/${target.accountId}`;
        const locationResource = `accounts/${target.accountId}/locations/${target.locationId}`;
        const exists = await GoogleLocationLink.exists({ workspace, locationResource });
        if (exists) { report.duplicates++; continue; }
        report.targetsMigrated++;
        if (!dryRun) await GoogleLocationLink.create({ workspace, googleConnection: connection._id, accountResource, locationResource, linkedBy: business.owner, status: 'linked' });
      }
    }
  }
  return report;
}
try {
  await mongoose.connect(mongoUri, { bufferCommands: false, serverSelectionTimeoutMS: 5000 });
  const result = await migrate();
  console.log(JSON.stringify(result, null, 2));
  if (dryRun) console.log('DRY RUN: no records were written. Re-run with --confirm only after reviewing this report.');
} catch (error) {
  report.failures.push({ name: error.name, message: error.message });
  console.error(JSON.stringify(report, null, 2));
  process.exitCode = 1;
} finally { await mongoose.disconnect(); }
