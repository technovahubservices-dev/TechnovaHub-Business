import crypto from 'node:crypto';
import mongoose from 'mongoose';
import sharp from 'sharp';
import InstagramConnection from '../models/InstagramConnection.js';
import InstagramPublication from '../models/InstagramPublication.js';
import MediaAsset from '../models/MediaAsset.js';
import { enqueueInstagramPublication } from '../services/jobQueue.js';
import { validateInstagramImageUrl } from '../services/instagramPublishingService.js';
import { createInstagramLifecycleService } from '../services/instagramLifecycleService.js';

const maxImageBytes = 5 * 1024 * 1024;
const maxCaptionLength = 2200;
const workspaceId = (req) => req.workspace?.workspace?._id || req.user?.activeWorkspace;
const safeError = (error) => String(error?.safeMessage || error?.message || 'Instagram request failed.')
  .replace(/bearer\s+[^\s]+/gi, 'Bearer [redacted]')
  .replace(/https?:\/\/[^\s]+/gi, '[endpoint]')
  .slice(0, 240);

function resultError(res, error, fallback = 'Instagram request failed.') {
  const status = Number.isInteger(error?.status) ? error.status : 400;
  return res.status(status >= 400 && status < 600 ? status : 400).json({ error: safeError(error) || fallback, code: error?.code || 'instagram_request_failed' });
}

function publicPublication(publication) {
  if (!publication) return null;
  return {
    id: String(publication._id),
    workspace: String(publication.workspace),
    instagramConnection: String(publication.instagramConnection),
    caption: publication.caption,
    mediaAsset: publication.mediaAsset ? String(publication.mediaAsset) : null,
    mediaProvider: publication.mediaProvider || 'EXTERNAL_URL',
    mediaUrl: publication.mediaUrl,
    providerContainerId: publication.providerContainerId || null,
    instagramMediaId: publication.instagramMediaId || null,
    status: publication.status,
    scheduledAt: publication.scheduledAt,
    publishedAt: publication.publishedAt || null,
    attemptCount: publication.attemptCount || 0,
    error: publication.error || null,
    createdAt: publication.createdAt,
    updatedAt: publication.updatedAt,
  };
}

export function createInstagramController({ config, connectionService, driveMediaService, lifecycleService = config?.appSecret ? createInstagramLifecycleService({ config }) : null } = {}) {
  const disabled = (_req, res) => res.status(503).json({ error: 'Instagram Unified Login is not configured.', code: 'instagram_not_configured' });
  if (!config?.enabled || !connectionService) return { disabled };
  const cookieName = config.secureCookie ? '__Host-technovahub-instagram' : 'technovahub-instagram';
  const cookieOptions = { httpOnly: true, secure: config.secureCookie, sameSite: config.secureCookie ? 'none' : 'lax', path: '/' };

  async function start(req, res) {
    try {
      const attempt = await connectionService.start(req.user._id, workspaceId(req));
      return res.cookie(cookieName, attempt.browser, { ...cookieOptions, maxAge: 10 * 60_000 }).json({ authorizationUrl: attempt.authorizationUrl });
    } catch (error) { return resultError(res, error, 'Unable to start Instagram authorization.'); }
  }

  async function callback(req, res) {
    const outcome = await connectionService.callback({ state: req.query.state, browser: req.cookies?.[cookieName], code: req.query.code, error: req.query.error });
    res.clearCookie(cookieName, cookieOptions);
    const destination = new URL(config.frontendUrl);
    destination.searchParams.set('instagram', outcome.result || 'authorization_failed');
    if (outcome.connection?.connectionId) destination.searchParams.set('connectionId', outcome.connection.connectionId);
    return res.redirect(303, destination.href);
  }

  async function deauthorize(req, res) {
    try {
      if (!lifecycleService) return res.status(503).json({ error: 'Instagram lifecycle callbacks are not configured.', code: 'instagram_lifecycle_not_configured' });
      await lifecycleService.deauthorize(req.body?.signed_request || req.query?.signed_request);
      return res.status(200).json({ success: true });
    } catch (error) { return resultError(res, error, 'Unable to process Instagram deauthorization.'); }
  }

  async function dataDeletion(req, res) {
    try {
      if (!lifecycleService) return res.status(503).json({ error: 'Instagram lifecycle callbacks are not configured.', code: 'instagram_lifecycle_not_configured' });
      const result = await lifecycleService.requestDeletion(req.body?.signed_request || req.query?.signed_request);
      const origin = new URL(config.redirectUri).origin;
      return res.status(200).json({ url: `${origin}/api/instagram/data-deletion/status?code=${encodeURIComponent(result.confirmationCode)}`, confirmation_code: result.confirmationCode });
    } catch (error) { return resultError(res, error, 'Unable to process Instagram data deletion.'); }
  }

  async function dataDeletionStatus(req, res) {
    try {
      if (!lifecycleService) return res.status(503).json({ error: 'Instagram lifecycle callbacks are not configured.', code: 'instagram_lifecycle_not_configured' });
      const result = await lifecycleService.status(req.query?.code);
      if (!result) return res.status(404).json({ error: 'Deletion request not found.', code: 'instagram_deletion_not_found' });
      return res.json({ confirmation_code: result.confirmationCode, status: result.status === 'COMPLETED' ? 'completed' : 'failed', requested_at: result.requestedAt, completed_at: result.completedAt || null });
    } catch (error) { return resultError(res, error, 'Unable to load Instagram deletion status.'); }
  }

  async function status(req, res) {
    try { return res.json(await connectionService.status(workspaceId(req), req.user._id)); }
    catch (error) { return resultError(res, error, 'Unable to load Instagram connection status.'); }
  }

  async function account(req, res) {
    try {
      const statusValue = await connectionService.status(workspaceId(req), req.user._id);
      const connection = statusValue.connections.find((item) => item.status === 'CONNECTED' && (!req.query.connectionId || item.connectionId === String(req.query.connectionId)));
      if (!connection) return res.status(404).json({ error: 'No connected Instagram account was found.', code: 'instagram_account_missing' });
      const verified = await connectionService.verify({ workspace: workspaceId(req), connectionId: connection.connectionId });
      return res.json({ account: { ...connection, ...verified, connectionId: connection.connectionId } });
    } catch (error) { return resultError(res, error, 'Unable to verify the Instagram account.'); }
  }

  async function pendingAccounts(req, res) {
    try {
      const value = await connectionService.accounts(workspaceId(req), req.query.connectionId, req.user._id);
      return value ? res.json(value) : res.status(404).json({ error: 'Instagram account selection is no longer available.', code: 'instagram_selection_missing' });
    } catch (error) { return resultError(res, error, 'Unable to load Instagram accounts.'); }
  }

  async function selectAccount(req, res) {
    try {
      const selected = await connectionService.select({ workspace: workspaceId(req), userId: req.user._id, connectionId: req.body?.connectionId, accountId: req.body?.accountId });
      return selected ? res.json({ connection: selected }) : res.status(404).json({ error: 'That Instagram account was not returned for this workspace authorization.', code: 'instagram_account_not_available' });
    } catch (error) { return resultError(res, error, 'Unable to connect the selected Instagram account.'); }
  }

  async function disconnect(req, res) {
    try {
      const removed = await connectionService.disconnect({ workspace: workspaceId(req), connectionId: req.params.id || req.query.connectionId || req.body?.connectionId });
      return removed ? res.status(204).end() : res.status(404).json({ error: 'Instagram connection not found.' });
    } catch (error) { return resultError(res, error, 'Unable to disconnect Instagram.'); }
  }

  async function uploadMedia(req, res) {
    try {
      if (!driveMediaService) return res.status(503).json({ error: 'Google Drive media storage is not configured for Instagram.', code: 'instagram_drive_not_configured' });
      if (!req.file || req.file.size > maxImageBytes || req.file.mimetype !== 'image/jpeg') return res.status(400).json({ error: 'Choose a JPEG image no larger than 5 MB.', code: 'image_file_invalid' });
      const metadata = await sharp(req.file.buffer, { failOn: 'error' }).metadata();
      if (metadata.format !== 'jpeg') return res.status(400).json({ error: 'The uploaded image is not a valid JPEG.', code: 'image_file_invalid' });
      const asset = await driveMediaService.upload({ workspaceId: workspaceId(req), connectionId: req.body?.googleConnectionId, userId: req.user._id, buffer: req.file.buffer, filename: String(req.file.originalname || 'instagram.jpg').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 255), mimeType: 'image/jpeg', size: req.file.size, width: metadata.width, height: metadata.height });
      return res.status(201).json({ media: { id: String(asset._id), url: asset.url, mimeType: asset.mimeType, size: asset.size, width: asset.width, height: asset.height, storage: 'GOOGLE_DRIVE' } });
    } catch (error) { return resultError(res, error, 'Unable to store the Instagram image in Google Drive.'); }
  }

  async function createPublication(req, res) {
    try {
      const workspace = workspaceId(req);
      const connectionId = String(req.body?.connectionId || '');
      const caption = typeof req.body?.caption === 'string' ? req.body.caption.trim() : '';
      if (!mongoose.isObjectIdOrHexString(connectionId)) return res.status(400).json({ error: 'A connected Instagram account is required.', code: 'instagram_connection_required' });
      if (caption.length > maxCaptionLength) return res.status(400).json({ error: `Caption must be no longer than ${maxCaptionLength} characters.`, code: 'caption_too_long' });
      const connection = await InstagramConnection.findOne({ _id: connectionId, workspace, status: 'CONNECTED' }).select('_id').lean();
      if (!connection) return res.status(404).json({ error: 'The selected Instagram account is not connected to this workspace.', code: 'instagram_connection_missing' });
      let mediaUrl = typeof req.body?.mediaUrl === 'string' ? req.body.mediaUrl.trim() : '';
      let mediaAsset;
      if (req.body?.mediaAssetId) {
        mediaAsset = await MediaAsset.findOne({ _id: req.body.mediaAssetId, workspace, status: 'ready', mimeType: 'image/jpeg' }).select('_id publicUrl googleConnection driveFileId').lean();
        if (!mediaAsset) return res.status(404).json({ error: 'The selected Instagram image is unavailable.', code: 'image_asset_missing' });
        if (!driveMediaService || !mediaAsset.googleConnection || !mediaAsset.driveFileId) return res.status(409).json({ error: 'Instagram images must be stored in Google Drive. Upload the image again after connecting Google Drive.', code: 'instagram_drive_media_required' });
        mediaUrl = mediaAsset.publicUrl || '';
      }
      if (!mediaUrl) return res.status(400).json({ error: 'Select an image before publishing.', code: 'image_required' });
      await validateInstagramImageUrl(mediaUrl, { probe: false });
      const scheduledAt = req.body?.scheduledAt ? new Date(req.body.scheduledAt) : new Date();
      if (!Number.isFinite(scheduledAt.getTime()) || scheduledAt < new Date(Date.now() - 5000)) return res.status(400).json({ error: 'scheduledAt must be now or a future date.', code: 'invalid_scheduled_at' });
      const idempotencyKey = String(req.get('Idempotency-Key') || req.body?.idempotencyKey || crypto.createHash('sha256').update(`${workspace}:${connectionId}:${mediaUrl}:${caption}:${scheduledAt.toISOString()}`).digest('hex')).slice(0, 200);
      let publication;
      try {
        publication = await InstagramPublication.create({ workspace, instagramConnection: connectionId, createdBy: req.user._id, caption, mediaAsset: mediaAsset?._id, mediaProvider: mediaAsset ? 'GOOGLE_DRIVE' : 'EXTERNAL_URL', googleConnection: mediaAsset?.googleConnection, driveFileId: mediaAsset?.driveFileId, mediaUrl, scheduledAt, status: 'SCHEDULED', idempotencyKey });
      } catch (error) {
        if (error?.code !== 11000) throw error;
        const duplicate = await InstagramPublication.findOne({ workspace, idempotencyKey }).lean();
        if (duplicate) return res.status(200).json({ publication: publicPublication(duplicate), deduplicated: true });
        throw error;
      }
      try {
        const job = await enqueueInstagramPublication({ publicationId: publication._id, workspace, scheduledAt });
        if (!job) throw Object.assign(new Error('Instagram publishing queue is unavailable.'), { code: 'queue_unavailable', status: 503 });
        publication = await InstagramPublication.findOneAndUpdate({ _id: publication._id, workspace, status: 'SCHEDULED' }, { $set: { queueJobId: job.id } }, { new: true }).lean();
      } catch (error) {
        await InstagramPublication.updateOne({ _id: publication._id, workspace, status: 'SCHEDULED' }, { $set: { status: 'FAILED', error: { code: 'queue_enqueue_failed', message: 'The Instagram publishing job could not be queued.', retryable: false } } }).catch(() => {});
        throw error;
      }
      return res.status(scheduledAt > new Date(Date.now() + 5000) ? 201 : 202).json({ publication: publicPublication(publication) });
    } catch (error) { return resultError(res, error, 'Unable to create the Instagram publication.'); }
  }

  async function history(req, res) {
    try {
      const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
      const filter = { workspace: workspaceId(req) };
      if (['DRAFT', 'SCHEDULED', 'PROCESSING', 'PUBLISHED', 'FAILED', 'CANCELLED'].includes(req.query.status)) filter.status = req.query.status;
      const publications = await InstagramPublication.find(filter).sort({ createdAt: -1 }).limit(limit).lean();
      return res.json({ publications: publications.map(publicPublication) });
    } catch (error) { return resultError(res, error, 'Unable to load Instagram publication history.'); }
  }

  async function details(req, res) {
    try {
      const publication = await InstagramPublication.findOne({ _id: req.params.id, workspace: workspaceId(req) }).lean();
      return publication ? res.json({ publication: publicPublication(publication) }) : res.status(404).json({ error: 'Instagram publication not found.' });
    } catch (error) { return resultError(res, error, 'Unable to load the Instagram publication.'); }
  }

  async function cancel(req, res) {
    try {
      const publication = await InstagramPublication.findOneAndUpdate({ _id: req.params.id, workspace: workspaceId(req), status: 'SCHEDULED' }, { $set: { status: 'CANCELLED' } }, { new: true }).lean();
      if (publication) return res.json({ publication: publicPublication(publication) });
      const existing = await InstagramPublication.findOne({ _id: req.params.id, workspace: workspaceId(req) }).select('status').lean();
      if (!existing) return res.status(404).json({ error: 'Instagram publication not found.' });
      return res.status(409).json({ error: `A ${existing.status.toLowerCase()} Instagram publication cannot be cancelled.`, code: 'publication_not_cancellable' });
    } catch (error) { return resultError(res, error, 'Unable to cancel the Instagram publication.'); }
  }

  return { start, callback, deauthorize, dataDeletion, dataDeletionStatus, status, account, pendingAccounts, selectAccount, disconnect, uploadMedia, createPublication, history, details, cancel };
}
