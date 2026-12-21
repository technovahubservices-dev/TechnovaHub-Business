import { businessMembershipFilter, hasLinkedGoogleLocation } from '../middleware/tenantMiddleware.js';
import Business from '../models/Business.js';
import { googleBusinessProfileClient } from '../services/googleBusinessProfileClient.js';
import { googleLocalPostsClient } from '../services/googleLocalPostsClient.js';
import { publicPost, readPostPayload } from '../services/googlePostPayload.js';
import { isGoogleId, pagination } from './googleDirectoryController.js';
import { createGoogleLocationLinkService } from '../services/googleLocationLinkService.js';
import { ConnectionResolutionError, resolveWorkspaceConnection } from '../services/googleConnectionResolver.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import mongoose from 'mongoose';
import { notifySafely } from '../services/notificationService.js';
import { enqueuePostPublishedEmailNotification } from '../services/jobQueue.js';
import { queueOrDeliverPostPublishedEmail } from '../services/postPublishedEmailService.js';

export async function listPostBusinesses(req, res) {
  const user = req.user._id;
  const businesses = await Business.find(businessMembershipFilter(user)).select('businessName owner').sort('businessName _id').lean();
  return res.json({ businesses: businesses.map(({ _id, businessName, owner }) => ({ id: _id, name: businessName, isOwner: owner.equals(user) })) });
}

function crossResult(value) {
  return value ? { instagramPublication: value } : {};
}

function failure(res, result, operation, instagramPublication) {
  if (result.connectionStatus) return res.status(409).json({ error: 'The Google connection requires attention.', code: result.connectionStatus, ...crossResult(instagramPublication) });
  if (!('providerError' in result)) return null;
  const status = result.providerError?.response?.status;
  const mutation = ['create', 'update', 'remove'].includes(operation);
  if (status === 403) return res.status(403).json({ error: 'Google denied access. Check the connected account’s location permissions and Google Cloud API access.', ...crossResult(instagramPublication) });
  if (status === 404) return res.status(404).json({ error: 'Google could not find this location or post for the selected account.', ...crossResult(instagramPublication) });
  if (status === 429) return res.status(429).json({ error: 'Google Business Profile rate limit reached. Try again later.', ...crossResult(instagramPublication) });
  if (status === 400 || status === 422) return res.status(422).json({ error: 'Google rejected the request. Check the post details, location eligibility, or page selection.', ...crossResult(instagramPublication) });
  return res.status(502).json(mutation
    ? { error: 'Google did not confirm the change. Refresh the Google posts list before trying again.', code: 'mutation_unconfirmed', ...crossResult(instagramPublication) }
    : { error: 'Google Business Profile is temporarily unavailable. Try again shortly.', ...crossResult(instagramPublication) });
}

export function createGooglePostsController(connection, profile = googleBusinessProfileClient, posts = googleLocalPostsClient, crossPublisher = null) {
  const locationLinks = createGoogleLocationLinkService();
  async function verifyTarget(access, accountId, locationId) {
    let pageToken;
    const visited = new Set();
    do {
      const data = await profile.locations(access, { pageSize: 100, pageToken }, accountId);
      if (data.locations?.some(({ name }) => name === `locations/${locationId}`)) return true;
      pageToken = data.nextPageToken;
      if (pageToken && visited.has(pageToken)) throw new Error('Google repeated a location page token.');
      visited.add(pageToken);
    } while (pageToken);
    return false;
  }

  function handler(operation) {
    return async (req, res) => {
      const { accountId, locationId, postId } = req.params;
      if (![accountId, locationId].every(isGoogleId) || (postId !== undefined && !isGoogleId(postId))) {
        return res.status(400).json({ error: 'Choose a valid Google account, location, and post.' });
      }
      const target = { accountId, locationId };
      const businessId = req.tenant.businessId;
      const user = req.user._id;
      let selectedConnection;
      if (businessId && mongoose.connection.readyState === 1) {
        try { selectedConnection = await resolveWorkspaceConnection({ userId: user, workspaceId: businessId, connectionId: req.query.connectionId }); }
        catch (error) { if (error instanceof ConnectionResolutionError) return res.status(error.status).json({ error: error.message, code: error.code }); throw error; }
        if (!['link', 'unlink', 'relink'].includes(operation)) {
          const link = await GoogleLocationLink.findOne({ workspace: businessId, locationResource: `accounts/${accountId}/locations/${locationId}`, status: 'linked' }).select('googleConnection').lean();
          if (!link || String(link.googleConnection) !== String(selectedConnection.connectionId)) return res.status(409).json({ error: 'The selected Google connection is not linked to this location.', code: 'connection_location_mismatch' });
        }
      }
      const parent = `accounts/${accountId}/locations/${locationId}`;
      const name = `${parent}/localPosts/${postId}`;

      if (operation === 'link' || operation === 'relink') {
        const verified = await connection.withAccessToken(user, (access) => verifyTarget(access, accountId, locationId), selectedConnection ? { workspace: selectedConnection.workspaceId, connectionId: selectedConnection.connectionId } : {});
        const error = failure(res, verified, operation);
        if (error) return error;
        if (!verified.data) return res.status(404).json({ error: 'The location is unavailable under this Google account.' });
        const result = operation === 'relink'
          ? await locationLinks.relink({ workspace: businessId, user, accountId, locationId, connectionId: selectedConnection?.connectionId })
          : await locationLinks.link({ workspace: businessId, user, accountId, locationId, connectionId: selectedConnection?.connectionId });
        if (result.error) return res.status(result.status).json({ error: result.error, code: result.code });
        return res.status(204).end();
      }
      if (operation === 'unlink') {
        const result = await locationLinks.unlink({ workspace: businessId, user, accountId, locationId });
        if (result.error) return res.status(result.status).json({ error: result.error, code: result.code });
        return res.status(204).end();
      }

      const page = operation === 'list' ? pagination(req.query, 100) : null;
      if (operation === 'list' && !page) return res.status(400).json({ error: 'Use a page size from 1 to 100 and a valid page token.' });
      const edited = operation === 'create' || operation === 'update';
      const postBody = edited && operation === 'create'
        ? Object.fromEntries(Object.entries(req.body || {}).filter(([field]) => !['alsoPublishToInstagram', 'instagramConnectionId', 'instagramMediaAssetId', 'instagramIdempotencyKey'].includes(field)))
        : req.body;
      const payload = edited ? readPostPayload(postBody, operation === 'update') : null;
      if (payload?.error) return res.status(400).json({ error: payload.error });
      if (operation === 'remove' && req.body?.confirmed !== true) {
        return res.status(400).json({ error: 'Confirm deletion of this Google post before continuing.' });
      }

      const linked = await hasLinkedGoogleLocation(businessId, user, accountId, locationId);
      if (!linked) return res.status(409).json({ error: 'A business owner must link this Google location to the selected business first.', code: 'location_not_linked' });

      let instagramPublication;
      if (operation === 'create' && req.body?.alsoPublishToInstagram === true) {
        if (!crossPublisher?.prepare) return res.status(503).json({ error: 'Instagram cross-publishing is not configured.', code: 'instagram_cross_publish_unavailable' });
        try {
          const prepared = await crossPublisher.prepare({
            workspaceId: businessId,
            userId: user,
            instagramConnectionId: req.body.instagramConnectionId,
            googleConnectionId: selectedConnection?.connectionId || req.query.connectionId,
            mediaAssetId: req.body.instagramMediaAssetId,
            caption: payload.post.summary,
            idempotencyKey: req.get('Idempotency-Key') || req.body.instagramIdempotencyKey,
          });
          instagramPublication = prepared.publication;
        } catch (error) {
          return res.status(Number(error?.status) || 409).json({ error: error?.message || 'Instagram cross-publishing could not be prepared.', code: error?.code || 'instagram_cross_publish_failed' });
        }
      }

      const result = await connection.withAccessToken(user, async (access) => {
        if (operation === 'list') return posts.list(access, parent, page);
        if (operation === 'create') return posts.create(access, parent, payload.post);
        if (operation === 'remove') return posts.remove(access, name);
        const existing = await posts.get(access, name);
        if (existing.topicType !== payload.topicType) return { typeMismatch: true };
        return posts.update(access, name, payload.post, payload.updateMask);
      }, selectedConnection ? { workspace: selectedConnection.workspaceId, connectionId: selectedConnection.connectionId } : {});
      const error = failure(res, result, operation, instagramPublication);
      if (error) return error;
      if (operation === 'remove') return res.status(204).end();
      if (operation === 'list') return res.json({
        posts: (result.data.localPosts ?? []).filter(({ name }) => name).map(publicPost), nextPageToken: result.data.nextPageToken ?? null,
      });
      if (result.data?.typeMismatch) return res.status(422).json({ error: 'Keep the existing post type when editing a Google post.' });
      if (!result.data?.name) return res.status(502).json({ error: 'Google did not confirm the change. Refresh the Google posts list before trying again.', code: 'mutation_unconfirmed', ...crossResult(instagramPublication) });
      void notifySafely({ workspace: businessId, recipient: user, type: 'POST_PUBLISHED', title: 'Google post published', message: 'Google confirmed your post publication.', relatedResourceType: 'google_post', relatedResourceId: result.data.name });
      if (operation === 'create' && businessId) void queueOrDeliverPostPublishedEmail({ workspaceId: businessId, eventKey: `google-post:${result.data.name}`, googleConnection: selectedConnection?.connectionId, accountId, locationId, googlePostId: result.data.name, publicationStatus: 'PUBLISHED', publishedAt: result.data.createTime || result.data.updateTime || new Date(), post: result.data }, { enqueue: enqueuePostPublishedEmailNotification, logger: console });
      return res.status(operation === 'create' ? 201 : 200).json({ post: publicPost(result.data), ...crossResult(instagramPublication) });
    };
  }

  return Object.fromEntries(['link', 'relink', 'unlink', 'list', 'create', 'update', 'remove'].map((operation) => [operation, handler(operation)]));
}
