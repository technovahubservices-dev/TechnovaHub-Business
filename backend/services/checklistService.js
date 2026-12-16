import Business from '../models/Business.js';
import ChecklistItem from '../models/ChecklistItem.js';
import GoogleConnection from '../models/GoogleConnection.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';

export const DEFAULT_CHECKLIST_ITEMS = Object.freeze([
  Object.freeze({ key: 'services_catalog', title: 'Add your business services to the catalogue.', classification: 'INTERNAL' }),
  Object.freeze({ key: 'content_calendar', title: 'Plan upcoming business content in the calendar.', classification: 'MANUAL' }),
  Object.freeze({ key: 'workspace_settings', title: 'Review your workspace settings.', classification: 'MANUAL' }),
]);

export const GOOGLE_CHECKLIST_ITEMS = Object.freeze([
  Object.freeze({ key: 'google_profile', title: 'Review the connected Google Business Profile location.', classification: 'GOOGLE_INTEGRATED' }),
  Object.freeze({ key: 'google_services_sync', title: 'Sync business services to Google Business Profile.', classification: 'GOOGLE_INTEGRATED' }),
  Object.freeze({ key: 'google_reviews_sync', title: 'Synchronize Google Business Profile reviews.', classification: 'GOOGLE_INTEGRATED' }),
  Object.freeze({ key: 'google_posts_automation', title: 'Review Google Posts automation settings.', classification: 'GOOGLE_INTEGRATED' }),
]);

async function queryChain(query) {
  return query?.lean ? query.lean() : query;
}

function isGoogleId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) && value !== '-';
}

function isValidLocationLink(link) {
  const [, accountId, locationId] = String(link?.locationResource ?? '').match(/^accounts\/([^/]+)\/locations\/([^/]+)$/) || [];
  return Boolean(
    link?.googleConnection
    && isGoogleId(accountId)
    && isGoogleId(locationId)
    && link.accountResource === `accounts/${accountId}`,
  );
}

export async function hasConnectedGoogleLocation(workspace, { linkModel = GoogleLocationLink, connectionModel = GoogleConnection } = {}) {
  if (!workspace || typeof linkModel.find !== 'function' || typeof connectionModel.find !== 'function') return false;
  const linkQuery = linkModel.find({ workspace, status: 'linked' });
  const links = await queryChain(linkQuery?.select ? linkQuery.select('googleConnection accountResource locationResource') : linkQuery);
  const connectionIds = (links ?? []).filter(isValidLocationLink).map((link) => link.googleConnection).filter(Boolean);
  if (!connectionIds.length) return false;
  try {
    const connectionQuery = connectionModel.find({
      _id: { $in: connectionIds },
      workspace,
      user: { $exists: true },
      'credentials.access': { $type: 'string', $ne: '' },
      'credentials.refresh': { $type: 'string', $ne: '' },
      'credentials.expiresAt': { $type: 'date' },
      reconnectRequired: { $ne: true },
      disconnectPending: { $ne: true },
    });
    const connections = await queryChain(connectionQuery?.select ? connectionQuery.select('_id workspace') : connectionQuery);
    return Boolean((connections ?? []).length);
  } catch {
    // A malformed legacy reference must not make the checklist request fail or
    // make an unverifiable Google location appear applicable.
    return false;
  }
}

function seedOperation(workspace, definition, updatedBy, applicable, upsert) {
  return {
    updateOne: {
      filter: { workspace, key: definition.key },
      update: {
        $set: { title: definition.title, classification: definition.classification, applicable },
        // Existing status, notes and assignment fields are deliberately absent
        // from $set so a backfill cannot reset user progress.
        $setOnInsert: { workspace, key: definition.key, status: 'PENDING', updatedBy },
      },
      upsert,
    },
  };
}

function definitionsFor(googleApplicable) {
  return [
    ...DEFAULT_CHECKLIST_ITEMS.map((definition) => ({ ...definition, applicable: true, upsert: true })),
    ...GOOGLE_CHECKLIST_ITEMS.map((definition) => ({ ...definition, applicable: googleApplicable, upsert: googleApplicable })),
  ];
}

async function existingChecklistItems(workspace, model) {
  if (typeof model.find !== 'function') throw new Error('Checklist model does not support reads.');
  const query = model.find({ workspace });
  return queryChain(query?.select ? query.select('key applicable') : query);
}

export async function previewChecklistItems({ workspace, model = ChecklistItem, linkModel = GoogleLocationLink, connectionModel = GoogleConnection } = {}) {
  if (!workspace) throw new Error('A workspace is required to preview checklist items.');
  const googleApplicable = await hasConnectedGoogleLocation(workspace, { linkModel, connectionModel });
  const definitions = definitionsFor(googleApplicable);
  const existing = await existingChecklistItems(workspace, model);
  const existingByKey = new Map((existing ?? []).map((item) => [item.key, item]));
  const applicableDefinitions = definitions.filter((definition) => definition.applicable);
  const missingKeys = applicableDefinitions.filter((definition) => !existingByKey.has(definition.key)).map((definition) => definition.key);
  const applicabilityChanges = definitions
    .filter((definition) => existingByKey.has(definition.key) && Boolean(existingByKey.get(definition.key).applicable) !== definition.applicable)
    .map((definition) => ({ key: definition.key, applicable: definition.applicable }));
  return {
    workspace,
    googleApplicable,
    existingKeys: [...existingByKey.keys()],
    missingKeys,
    applicabilityChanges,
  };
}

export async function ensureChecklistItems({ workspace, updatedBy, model = ChecklistItem, linkModel = GoogleLocationLink, connectionModel = GoogleConnection } = {}) {
  if (!workspace) throw new Error('A workspace is required to seed checklist items.');
  const googleApplicable = await hasConnectedGoogleLocation(workspace, { linkModel, connectionModel });
  const operations = definitionsFor(googleApplicable).map((definition) => seedOperation(workspace, definition, updatedBy, definition.applicable, definition.upsert));
  if (typeof model.bulkWrite !== 'function') throw new Error('Checklist model does not support idempotent seeding.');
  try {
    await model.bulkWrite(operations, { ordered: false });
  } catch (error) {
    // The existing unique workspace+key index is the concurrency boundary. A
    // concurrent seeder can win an upsert and report a duplicate-key result;
    // the already-created record is safe and should not make checklist reads fail.
    const duplicateOnly = error?.code === 11000 || (Array.isArray(error?.writeErrors) && error.writeErrors.length && error.writeErrors.every((item) => item.code === 11000));
    if (!duplicateOnly) throw error;
  }
  return { workspace, googleApplicable, keys: operations.map(({ updateOne }) => updateOne.filter.key) };
}

export async function backfillChecklistItems({ workspaceModel = Business, ...dependencies } = {}) {
  const query = workspaceModel.find({});
  const workspaces = await queryChain(query?.select ? query.select('_id owner') : query);
  const results = [];
  for (const workspace of workspaces ?? []) {
    results.push(await ensureChecklistItems({ workspace: workspace._id, updatedBy: workspace.owner, ...dependencies }));
  }
  return { workspaces: results.length, results };
}

export async function previewChecklistBackfill({ workspaceModel = Business, ...dependencies } = {}) {
  const query = workspaceModel.find({});
  const workspaces = await queryChain(query?.select ? query.select('_id') : query);
  const results = [];
  for (const workspace of workspaces ?? []) {
    results.push(await previewChecklistItems({ workspace: workspace._id, ...dependencies }));
  }
  return {
    workspaces: results.length,
    missingItems: results.reduce((count, result) => count + result.missingKeys.length, 0),
    applicabilityChanges: results.reduce((count, result) => count + result.applicabilityChanges.length, 0),
    results,
  };
}
