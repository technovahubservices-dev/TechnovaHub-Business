import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(scriptDir, '..', '.env') });

const workspaceId = process.env.SCHEDULER_DIAGNOSTIC_WORKSPACE || '6b22797aab001075b8fd8de8';
const connectionPrefix = process.env.SCHEDULER_DIAGNOSTIC_CONNECTION_PREFIX || '6b228846';
const timezone = process.env.SCHEDULER_DIAGNOSTIC_TIMEZONE || 'Asia/Kolkata';
const start = new Date(process.env.SCHEDULER_DIAGNOSTIC_START || '2026-12-30T09:12:00.000Z');
const end = new Date(process.env.SCHEDULER_DIAGNOSTIC_END || '2026-12-30T09:27:00.000Z');

const fail = (message) => { throw new Error(message); };
if (!mongoose.isObjectIdOrHexString(workspaceId)) fail('SCHEDULER_DIAGNOSTIC_WORKSPACE must be a valid ObjectId.');
if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start > end) fail('Diagnostic time bounds are invalid.');
if (!process.env.MONGODB_URI) fail('MONGODB_URI is required.');

const oid = new mongoose.Types.ObjectId(workspaceId);
const safeDate = (value) => value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : value ?? null;
const safeSettings = (row) => ({
  id: String(row._id),
  workspace: String(row.workspace),
  googleConnection: row.googleConnection ? String(row.googleConnection) : null,
  accountId: row.accountId ?? null,
  locationId: row.locationId ?? null,
  postMode: row.postMode ?? null,
  automaticPostsEnabled: row.automaticPostsEnabled === true,
  consentStatus: row.consentStatus ?? null,
  consentVersion: row.consentVersion ?? null,
  consentAcceptedAt: safeDate(row.consentAcceptedAt),
  consentRevokedAt: safeDate(row.consentRevokedAt),
  postingFrequency: row.postingFrequency ?? null,
  preferredPostingDays: Array.isArray(row.preferredPostingDays) ? row.preferredPostingDays : [],
  preferredPostingTimes: Array.isArray(row.preferredPostingTimes) ? row.preferredPostingTimes : [],
  timezone: row.timezone ?? null,
  generationLeadTimeMinutes: row.generationLeadTimeMinutes ?? null,
  generationStatus: row.generationStatus ? {
    lastRunAt: safeDate(row.generationStatus.lastRunAt),
    lastSuccessAt: safeDate(row.generationStatus.lastSuccessAt),
    lastResult: row.generationStatus.lastResult ?? null,
    lastError: row.generationStatus.lastError ?? null,
    nextExpectedRunAt: safeDate(row.generationStatus.nextExpectedRunAt),
    nextGenerationAt: safeDate(row.generationStatus.nextGenerationAt),
    nextConfiguredGenerationAt: safeDate(row.generationStatus.nextConfiguredGenerationAt),
    nextConfiguredPublicationAt: safeDate(row.generationStatus.nextConfiguredPublicationAt),
    generatedCount: row.generationStatus.generatedCount ?? null,
  } : null,
});

let connected = false;
try {
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10_000, connectTimeoutMS: 10_000, maxPoolSize: 1, autoIndex: false });
  connected = true;
  const collection = mongoose.connection.db.collection('googlepostautomationsettings');
  const rows = await collection.find(
    { workspace: oid },
    { projection: { workspace: 1, googleConnection: 1, accountId: 1, locationId: 1, postMode: 1, automaticPostsEnabled: 1, consentStatus: 1, consentVersion: 1, consentAcceptedAt: 1, consentRevokedAt: 1, postingFrequency: 1, preferredPostingDays: 1, preferredPostingTimes: 1, timezone: 1, generationLeadTimeMinutes: 1, generationStatus: 1 } },
  ).sort({ _id: 1 }).toArray();
  const selected = rows.filter((row) => ['AUTOMATIC', 'SUGGESTIONS_ONLY'].includes(row.postMode));
  const targetRows = rows.filter((row) => String(row.googleConnection || '').startsWith(connectionPrefix));
  const expected = { workspace: workspaceId, googleConnectionPrefix: connectionPrefix, timezone, start: start.toISOString(), end: end.toISOString(), expectedPostingDays: [3], expectedPostingTimes: ['14:57'], expectedLeadMinutes: 15 };
  const mismatches = targetRows.map((row) => {
    const issues = [];
    if (String(row.workspace) !== workspaceId) issues.push('workspace_mismatch');
    if (!Array.isArray(row.preferredPostingDays) || row.preferredPostingDays.join(',') !== '3') issues.push('preferredPostingDays_mismatch');
    if (!Array.isArray(row.preferredPostingTimes) || row.preferredPostingTimes.join(',') !== '14:57') issues.push('preferredPostingTimes_mismatch');
    if (row.timezone !== timezone) issues.push('timezone_mismatch');
    if (Number(row.generationLeadTimeMinutes) !== 15) issues.push('generationLeadTimeMinutes_mismatch');
    return { id: String(row._id), issues };
  });
  const runsInWindow = selected.flatMap((row) => {
    const lastRun = row.generationStatus?.lastRunAt ? new Date(row.generationStatus.lastRunAt) : null;
    return lastRun && lastRun >= start && lastRun <= end ? [{ settingsId: String(row._id), lastRunAt: lastRun.toISOString(), lastResult: row.generationStatus.lastResult ?? null, lastError: row.generationStatus.lastError ?? null, generatedCount: row.generationStatus.generatedCount ?? null }] : [];
  });
  process.stdout.write(`${JSON.stringify({ readOnly: true, collection: 'googlepostautomationsettings', expected, counts: { allWorkspaceSettings: rows.length, workerEligibleSettings: selected.length, connectionPrefixMatches: targetRows.length }, settings: rows.map(safeSettings), mismatches, persistedRunsInWindow: runsInWindow, limitation: 'MongoDB stores only the latest generationStatus; individual scheduler log executions and dueSlotCount require Render worker logs.' }, null, 2)}\n`);
} finally {
  if (connected) await mongoose.disconnect();
}
