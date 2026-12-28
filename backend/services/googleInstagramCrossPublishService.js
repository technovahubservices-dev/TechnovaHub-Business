import crypto from 'node:crypto';
import mongoose from 'mongoose';
import InstagramConnection from '../models/InstagramConnection.js';
import InstagramPublication from '../models/InstagramPublication.js';
import GoogleConnection from '../models/GoogleConnection.js';
import MediaAsset from '../models/MediaAsset.js';
import { enqueueInstagramPublication } from './jobQueue.js';

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_CAPTION_LENGTH = 2200;

function crossPublicationKey({ workspaceId, draftId, instagramConnectionId, mediaAssetId, caption, scheduledAt }) {
  return crypto.createHash('sha256').update(JSON.stringify({
    workspaceId: String(workspaceId),
    draftId: draftId ? String(draftId) : '',
    instagramConnectionId: String(instagramConnectionId),
    mediaAssetId: String(mediaAssetId),
    caption: String(caption || ''),
    scheduledAt: draftId ? new Date(scheduledAt).toISOString() : '',
  })).digest('hex');
}

function publicPublication(publication) {
  return {
    id: String(publication._id),
    status: publication.status,
    scheduledAt: publication.scheduledAt,
    publishedAt: publication.publishedAt || null,
    error: publication.error || null,
    attemptCount: publication.attemptCount || 0,
  };
}

function failure(message, code, status = 409) {
  return Object.assign(new Error(message), { code, status });
}

export function createGoogleInstagramCrossPublishService({
  instagramConnectionModel = InstagramConnection,
  googleConnectionModel = GoogleConnection,
  assetModel = MediaAsset,
  publicationModel = InstagramPublication,
  assetReadyStatuses = ['ready'],
  allowUnknownSize = false,
  driveMediaService,
  enqueue = enqueueInstagramPublication,
  now = () => new Date(),
} = {}) {
  async function prepare({
    workspaceId,
    userId,
    instagramConnectionId,
    googleConnectionId,
    mediaAssetId,
    caption,
    scheduledAt = now(),
    draftId,
    idempotencyKey,
    mediaUrl,
    googlePostOperationId,
  } = {}) {
    if (!mongoose.isObjectIdOrHexString(workspaceId)) throw failure('A workspace is required for Instagram cross-publishing.', 'workspace_required', 400);
    if (!mongoose.isObjectIdOrHexString(userId)) throw failure('An authenticated user is required for Instagram cross-publishing.', 'user_required', 403);
    if (!mongoose.isObjectIdOrHexString(instagramConnectionId)) throw failure('Connect an Instagram account before cross-publishing.', 'instagram_connection_required');
    if (!mongoose.isObjectIdOrHexString(googleConnectionId)) throw failure('Select a Google Drive connection before cross-publishing.', 'drive_connection_required');
    if (!mongoose.isObjectIdOrHexString(mediaAssetId)) throw failure('Upload a JPEG image to Google Drive before cross-publishing.', 'instagram_media_required');
    if (typeof caption !== 'string' || caption.length > MAX_CAPTION_LENGTH) throw failure(`Instagram caption must be no longer than ${MAX_CAPTION_LENGTH} characters.`, 'caption_too_long', 400);
    const at = new Date(scheduledAt);
    if (!Number.isFinite(at.getTime())) throw failure('Choose a valid publication time.', 'invalid_scheduled_at', 400);

    const [instagramConnection, googleConnection, asset] = await Promise.all([
      instagramConnectionModel.findOne({ _id: instagramConnectionId, workspace: workspaceId, status: 'CONNECTED' }).select('_id workspace status').lean(),
      googleConnectionModel.findOne({ _id: googleConnectionId, workspace: workspaceId, user: userId }).select('_id workspace user').lean(),
      assetModel.findOne({ _id: mediaAssetId, workspace: workspaceId, status: { $in: assetReadyStatuses } }).select('_id workspace googleConnection driveFileId mimeType size status').lean(),
    ]);
    if (!instagramConnection) throw failure('The selected Instagram account is not connected to this workspace.', 'instagram_connection_missing');
    if (!googleConnection) throw failure('The selected Google Drive connection is not available in this workspace.', 'drive_connection_not_found', 403);
    if (!asset?.driveFileId || String(asset.googleConnection) !== String(googleConnectionId)) throw failure('Upload the image through the selected Google Drive connection.', 'drive_asset_scope_mismatch');
    if (asset.mimeType !== 'image/jpeg') throw failure('Instagram cross-publishing requires a JPEG image.', 'image_format_invalid', 400);
    if ((!allowUnknownSize && !Number.isFinite(Number(asset.size))) || (Number.isFinite(Number(asset.size)) && Number(asset.size) > MAX_IMAGE_BYTES)) throw failure('The Instagram image must be no larger than 5 MB.', 'image_file_too_large', 400);
    if (!driveMediaService?.refreshForPublication) throw failure('Google Drive media storage is not configured for Instagram.', 'instagram_drive_not_configured', 503);

    // This verifies the current Drive metadata and permission before Google
    // publication starts. The worker refreshes the URL again immediately
    // before creating the Meta container for future scheduled posts.
    const refreshed = mediaUrl
      ? { url: mediaUrl }
      : await driveMediaService.refreshForPublication({
        workspaceId,
        assetId: asset._id,
        googleConnectionId,
        driveFileId: asset.driveFileId,
      });
    if (!refreshed?.url) throw failure('Google Drive did not provide a public media URL.', 'drive_media_url_missing', 503);

    const key = String(idempotencyKey || crossPublicationKey({ workspaceId, draftId, instagramConnectionId, mediaAssetId, caption, scheduledAt: at })).slice(0, 200);
    const existing = await publicationModel.findOne({ workspace: workspaceId, idempotencyKey: key }).lean();
    if (existing) return { publication: publicPublication(existing), deduplicated: true };

    let publication;
    try {
      publication = await publicationModel.create({
        workspace: workspaceId,
        instagramConnection: instagramConnectionId,
        createdBy: userId,
        caption: caption.trim(),
        mediaAsset: asset._id,
        mediaProvider: 'GOOGLE_DRIVE',
        googleConnection: googleConnectionId,
        ...(googlePostOperationId ? { googlePostOperation: googlePostOperationId } : {}),
        driveFileId: asset.driveFileId,
        mediaUrl: refreshed.url,
        scheduledAt: at,
        status: 'SCHEDULED',
        idempotencyKey: key,
      });
    } catch (error) {
      if (error?.code === 11000) {
        const duplicate = await publicationModel.findOne({ workspace: workspaceId, idempotencyKey: key }).lean();
        if (duplicate) return { publication: publicPublication(duplicate), deduplicated: true };
      }
      throw error;
    }

    try {
      const job = await enqueue({ publicationId: publication._id, workspace: workspaceId, scheduledAt: at });
      if (!job) throw failure('The Instagram publishing queue is unavailable.', 'queue_unavailable', 503);
      const updated = await publicationModel.findOneAndUpdate(
        { _id: publication._id, workspace: workspaceId, status: 'SCHEDULED' },
        { $set: { queueJobId: job.id } },
        { new: true },
      ).lean();
      if (updated) publication = updated;
      else {
        publication = await publicationModel.findOne({ _id: publication._id, workspace: workspaceId }).lean();
        if (!publication) throw failure('The Instagram publication could not be persisted.', 'publication_persistence_failed', 503);
      }
    } catch (error) {
      await publicationModel.updateOne({ _id: publication._id, workspace: workspaceId, status: 'SCHEDULED' }, { $set: { status: 'FAILED', error: { code: 'queue_enqueue_failed', message: 'The Instagram publishing job could not be queued.', retryable: false } } }).catch(() => {});
      throw error;
    }
    return { publication: publicPublication(publication), deduplicated: false };
  }

  return { prepare };
}

export { crossPublicationKey };
