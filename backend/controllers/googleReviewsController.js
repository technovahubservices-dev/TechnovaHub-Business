import { hasLinkedGoogleLocation } from '../middleware/tenantMiddleware.js';
import { googleReviewsClient } from '../services/googleReviewsClient.js';
import { isGoogleId, pagination, sendConnectionError } from './googleDirectoryController.js';
import { ConnectionResolutionError, resolveWorkspaceConnection } from '../services/googleConnectionResolver.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import mongoose from 'mongoose';

const sortOrders = new Set(['rating', 'rating desc', 'updateTime desc']);
const ratings = new Map([['ONE', 1], ['TWO', 2], ['THREE', 3], ['FOUR', 4], ['FIVE', 5]]);
const validReviewId = (id) => typeof id === 'string' && /^[A-Za-z0-9_~.+=-]{1,512}$/.test(id) && id !== '.' && id !== '..';

function reviewResourceId(review, locationId) {
  const match = /^accounts\/[^/]+\/locations\/([^/]+)\/reviews\/([^/]+)$/.exec(review?.name ?? '');
  return match?.[1] === locationId && validReviewId(match[2]) ? match[2] : null;
}

function publicReply(reply) {
  return reply ? {
    comment: reply.comment ?? '', updateTime: reply.updateTime ?? null,
    state: reply.reviewReplyState ?? null, policyViolation: reply.policyViolation ?? null,
  } : null;
}

function publicReview(review, id) {
  const anonymous = review.reviewer?.isAnonymous === true;
  return {
    id,
    reviewer: {
      displayName: anonymous ? null : review.reviewer?.displayName ?? null,
      profilePhotoUrl: anonymous ? null : review.reviewer?.profilePhotoUrl ?? null,
      isAnonymous: anonymous,
    },
    starRating: ratings.get(review.starRating) ?? null,
    comment: review.comment ?? '', createTime: review.createTime ?? null, updateTime: review.updateTime ?? null,
    reply: publicReply(review.reviewReply),
  };
}

function sendProviderError(res, error, { mutationSent, pageToken }) {
  const status = error?.response?.status;
  if (status === 403) return res.status(403).json({ error: 'Google denied review access. Check your Google account’s permissions for this location.' });
  if (status === 404) return res.status(404).json({ error: 'Google could not find this location, review, or owner reply.' });
  if (status === 429) return res.status(429).json({ error: 'Google Business Profile rate limit reached. Try again later.' });
  if (status === 400 && pageToken) return res.status(400).json({ error: 'Google rejected this page token. Reload the reviews from the first page.' });
  if ([400, 412, 422].includes(status)) return res.status(422).json({ error: 'Google rejected the request. Check that the location is verified and that the reply follows Google’s review policies.' });
  return res.status(502).json(mutationSent
    ? { error: 'Google did not confirm the change. Refresh the reviews before trying again.', code: 'mutation_unconfirmed' }
    : { error: 'Google reviews are temporarily unavailable. Try again shortly.' });
}

export function createGoogleReviewsController(connection, reviews = googleReviewsClient) {
  function handle(operation) {
    return async (req, res) => {
      const { accountId, locationId, orderBy = 'updateTime desc' } = req.query;
      const listing = operation === 'list';
      const workspaceId = req.tenant?.businessId ?? req.user.activeWorkspace;
      let selectedConnection;
      if (workspaceId && mongoose.connection.readyState === 1) {
        try { selectedConnection = await resolveWorkspaceConnection({ userId: req.user._id, workspaceId, connectionId: req.query.connectionId }); }
        catch (error) { if (error instanceof ConnectionResolutionError) return res.status(error.status).json({ error: error.message, code: error.code }); throw error; }
        const link = await GoogleLocationLink.findOne({ workspace: workspaceId, locationResource: `accounts/${accountId}/locations/${locationId}`, status: 'linked' }).select('googleConnection').lean();
        if (!link) return res.status(409).json({ error: 'A business owner must link this Google location to the selected business first.', code: 'location_not_linked' });
        if (String(link.googleConnection) !== String(selectedConnection.connectionId)) return res.status(409).json({ error: 'The selected Google connection is not linked to this location.', code: 'connection_location_mismatch' });
      }
      const { reviewId } = req.params;
      if (![accountId, locationId].every(isGoogleId) || (!listing && !validReviewId(reviewId))) {
        return res.status(400).json({ error: 'Choose a valid Google account, location, and review.' });
      }

      const page = listing ? pagination(req.query, 50) : null;
      if (listing && (!page || !sortOrders.has(orderBy))) {
        return res.status(400).json({ error: 'Use a page size from 1 to 50, a valid page token, and a supported review sort order.' });
      }
      const comment = typeof req.body?.comment === 'string' ? req.body.comment.trim() : '';
      if (operation === 'update' && (!comment || Buffer.byteLength(comment, 'utf8') > 4096)) {
        return res.status(400).json({ error: 'Enter a reply of up to 4,096 UTF-8 bytes.' });
      }

      const user = req.user._id;
      if (!await hasLinkedGoogleLocation(req.tenant.businessId, user, accountId, locationId)) {
        return res.status(409).json({ error: 'A business owner must link this Google location to the selected business first.', code: 'location_not_linked' });
      }

      const parent = `accounts/${accountId}/locations/${locationId}`;
      let mutationSent = false;
      const result = await connection.withAccessToken(user, async (access) => {
        if (listing) return { page: await reviews.list(access, parent, { ...page, orderBy }) };

        const review = await reviews.get(access, parent, reviewId);
        if (reviewResourceId(review, locationId) !== reviewId) return { missing: 'Review is unavailable at this location.' };
        if (operation === 'delete' && !review.reviewReply) return { missing: 'This review has no owner reply to delete.' };

        mutationSent = true;
        if (operation === 'update') return { reply: await reviews.updateReply(access, parent, reviewId, comment) };
        await reviews.deleteReply(access, parent, reviewId);
        return {};
      }, selectedConnection ? { workspace: selectedConnection.workspaceId, connectionId: selectedConnection.connectionId } : {});
      if (result.connectionStatus) return sendConnectionError(res, result.connectionStatus);
      if ('providerError' in result) return sendProviderError(res, result.providerError, { mutationSent, pageToken: page?.pageToken });
      if (result.data.missing) return res.status(404).json({ error: result.data.missing });

      if (listing) {
        const data = result.data.page;
        if (!data || typeof data !== 'object' || Array.isArray(data) || (data.reviews !== undefined && !Array.isArray(data.reviews))) {
          return sendProviderError(res, null, { mutationSent: false });
        }
        return res.json({
          reviews: (data.reviews ?? []).flatMap((review) => {
            const id = reviewResourceId(review, locationId);
            return id ? [publicReview(review, id)] : [];
          }),
          averageRating: Number.isFinite(data.averageRating) && data.averageRating >= 1 && data.averageRating <= 5 ? data.averageRating : null,
          totalReviewCount: Number.isInteger(data.totalReviewCount) && data.totalReviewCount >= 0 ? data.totalReviewCount : null,
          nextPageToken: data.nextPageToken || null,
        });
      }
      if (operation === 'delete') return res.status(204).end();
      if (typeof result.data.reply?.comment !== 'string') return sendProviderError(res, null, { mutationSent });
      return res.json({ reply: publicReply(result.data.reply) });
    };
  }
  return { list: handle('list'), update: handle('update'), delete: handle('delete') };
}
