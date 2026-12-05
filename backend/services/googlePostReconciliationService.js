import GooglePostPublicationOperation from '../models/GooglePostPublicationOperation.js';
import GooglePostAutomationSettings from '../models/GooglePostAutomationSettings.js';
import ContentDraft from '../models/ContentDraft.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import GoogleConnection from '../models/GoogleConnection.js';
import { googleLocalPostsClient } from './googleLocalPostsClient.js';

export async function reconcileGooglePostOperation({ operationId, workspaceId, connectionService, posts = googleLocalPostsClient, now = new Date() }) {
  const operation = await GooglePostPublicationOperation.findOneAndUpdate({ _id: operationId, workspace: workspaceId, status: { $in: ['UNCERTAIN', 'RECONCILIATION_PENDING'] } }, { $set: { status: 'RECONCILIATION_PENDING', reconciliationStatus: 'RUNNING' } }, { new: true }).lean();
  if (!operation) return { status: 'DUPLICATE', reasonCode: 'reconciliation_not_claimed' };
  const [settings, link, draft, connection] = await Promise.all([
    GooglePostAutomationSettings.findOne({ workspace: workspaceId, googleConnection: operation.googleConnection, accountId: operation.accountId, locationId: operation.locationId }).lean(),
    GoogleLocationLink.findOne({ workspace: workspaceId, googleConnection: operation.googleConnection, accountResource: `accounts/${operation.accountId}`, locationResource: `accounts/${operation.accountId}/locations/${operation.locationId}`, status: 'linked' }).lean(),
    ContentDraft.findOne({ _id: operation.draft, workspace: workspaceId, googleConnection: operation.googleConnection, accountId: operation.accountId, locationId: operation.locationId }).lean(),
    GoogleConnection.findOne({ _id: operation.googleConnection, workspace: workspaceId }).select('user').lean(),
  ]);
  const acceptedAt = settings?.consentAcceptedAt ? new Date(settings.consentAcceptedAt) : null;
  const validConsent = settings?.consentStatus === 'GRANTED' && settings.consentVersion === 'v1' && acceptedAt && Number.isFinite(acceptedAt.getTime()) && acceptedAt <= now && !settings.consentRevokedAt;
  if (!settings?.automaticPostsEnabled || settings.postMode !== 'AUTOMATIC' || !validConsent || !link || !draft) { await GooglePostPublicationOperation.updateOne({ _id: operation._id }, { $set: { status: 'BLOCKED', reconciliationStatus: 'BLOCKED', errorReason: 'eligibility_failed' } }); return { status: 'BLOCKED', reasonCode: 'eligibility_failed' }; }
  try {
    const rows = [];
    let pageToken;
    for (let page = 0; page < 20; page += 1) {
      const result = await connectionService.withAccessToken(connection?.user, (token) => posts.list(token, `accounts/${operation.accountId}/locations/${operation.locationId}`, { pageSize: 100, ...(pageToken ? { pageToken } : {}) }));
      rows.push(...(result?.localPosts ?? result?.posts ?? []));
      const next = result?.nextPageToken;
      if (!next || next === pageToken) break;
      pageToken = next;
    }
    const intended = rows.filter((post) => post.summary === draft.content && post.topicType === draft.topicType);
    if (intended.length === 1) { const id = intended[0].name || intended[0].id; await ContentDraft.updateOne({ _id: draft._id, workspace: workspaceId }, { $set: { status: 'PUBLISHED', 'publication.googlePostId': id, 'publication.publishedAt': now } }); await GooglePostPublicationOperation.updateOne({ _id: operation._id }, { $set: { status: 'PUBLISHED', reconciliationStatus: 'CONFIRMED', googlePostId: id, publishedAt: now, completedAt: now, errorReason: null } }); return { status: 'PUBLISHED', googlePostId: id }; }
    await GooglePostPublicationOperation.updateOne({ _id: operation._id }, { $set: { status: 'BLOCKED', reconciliationStatus: intended.length ? 'AMBIGUOUS' : 'NOT_CONFIRMED', errorReason: intended.length ? 'ambiguous_match' : 'not_confirmed' } });
    return { status: 'BLOCKED', reasonCode: intended.length ? 'ambiguous_match' : 'not_confirmed' };
  } catch (error) { await GooglePostPublicationOperation.updateOne({ _id: operation._id }, { $set: { status: 'RECONCILIATION_PENDING', reconciliationStatus: 'RETRY_REQUIRED', errorReason: error?.code || 'reconciliation_failed' } }); return { status: 'RECONCILIATION_PENDING', reasonCode: error?.code || 'reconciliation_failed' }; }
}
