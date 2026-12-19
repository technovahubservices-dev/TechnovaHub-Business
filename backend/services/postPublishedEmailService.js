import { BRANDING } from '../config/branding.js';
import Business from '../models/Business.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import GooglePostPublishedEmailNotification from '../models/GooglePostPublishedEmailNotification.js';
import MonthlyReportSettings from '../models/MonthlyReportSettings.js';
import { normalizeRecipientEmail, readResendConfig, resendIdempotencyKey } from './monthlyAnalyticsReportService.js';
import { assertTimezone } from './postTimezone.js';

const DEFAULT_TIMEZONE = 'Asia/Kolkata';
const LEASE_MS = 30 * 60 * 1000;
const TERMINAL_STATUSES = new Set(['SENT', 'SKIPPED_DISABLED', 'SKIPPED_RECIPIENT_MISSING']);

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[character]));
}

function safeHttpUrl(value) {
  try {
    const parsed = new URL(String(value ?? ''));
    return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password ? parsed.href : '';
  } catch { return ''; }
}

function safeTimezone(value) {
  try { return assertTimezone(value || DEFAULT_TIMEZONE); } catch { return DEFAULT_TIMEZONE; }
}

function formatPublicationDate(value, timezone) {
  const date = new Date(value ?? Date.now());
  if (!Number.isFinite(date.getTime())) return 'Date unavailable';
  return new Intl.DateTimeFormat('en-IN', { timeZone: safeTimezone(timezone), dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function postTypeLabel(value) {
  return ({ STANDARD: 'Standard update', EVENT: 'Event', OFFER: 'Offer', ALERT: 'Alert' }[String(value ?? '').toUpperCase()] || String(value || 'Google Business Profile post'));
}

function normalizedPost(input = {}) {
  const post = input.post && typeof input.post === 'object' ? input.post : input;
  const postType = postTypeLabel(post.topicType ?? post.postType);
  const title = String(post.title || post.event?.title || post.offer?.couponCode || `${postType} published`).trim().slice(0, 200);
  const content = String(post.content ?? post.summary ?? '').trim().slice(0, 1500);
  return { postType, title, content, postUrl: safeHttpUrl(input.postUrl || post.url || post.searchUrl || post.googleUrl) };
}

export function buildPostPublishedEmail({ businessName, locationName, postTitle, postContent, postType, publishedAt, timezone, postUrl, dashboardUrl }) {
  const safeBusiness = escapeHtml(businessName || 'Business');
  const safeLocation = escapeHtml(locationName || 'Google Business Profile location');
  const safeTitle = escapeHtml(postTitle || 'Google Business Profile post');
  const safeContent = escapeHtml(postContent || '');
  const safeType = escapeHtml(postType || 'Google Business Profile post');
  const safePublishedAt = escapeHtml(formatPublicationDate(publishedAt, timezone));
  const validPostUrl = safeHttpUrl(postUrl);
  const validDashboardUrl = safeHttpUrl(dashboardUrl);
  const postLink = validPostUrl ? `<p><a href="${escapeHtml(validPostUrl)}">View the published post</a></p>` : '';
  const dashboardLink = validDashboardUrl ? `<p><a href="${escapeHtml(validDashboardUrl)}">Open the ${escapeHtml(BRANDING.displayName)} dashboard</a></p>` : '';
  const html = `<!doctype html><html><body style="margin:0;background:#f4f6fb;color:#172033;font-family:Arial,sans-serif"><div style="max-width:620px;margin:24px auto;padding:32px;background:#fff;border:1px solid #e4e8f0;border-radius:14px"><p style="margin:0 0 22px;color:#635bdb;font-size:20px;font-weight:700">${escapeHtml(BRANDING.displayName)}</p><h1 style="margin:0 0 12px;font-size:24px">Your Google Business Profile post has been published</h1><p style="color:#667085;line-height:1.6">Google confirmed the publication successfully. Here are the details:</p><dl style="line-height:1.7"><dt style="color:#667085;font-size:12px">Business</dt><dd style="margin:0 0 10px;font-weight:700">${safeBusiness}</dd><dt style="color:#667085;font-size:12px">Location</dt><dd style="margin:0 0 10px;font-weight:700">${safeLocation}</dd><dt style="color:#667085;font-size:12px">Post title</dt><dd style="margin:0 0 10px;font-weight:700">${safeTitle}</dd><dt style="color:#667085;font-size:12px">Post type</dt><dd style="margin:0 0 10px">${safeType}</dd><dt style="color:#667085;font-size:12px">Published</dt><dd style="margin:0 0 10px">${safePublishedAt} (${escapeHtml(safeTimezone(timezone))})</dd><dt style="color:#667085;font-size:12px">Status</dt><dd style="margin:0 0 10px;color:#185d48;font-weight:700">Published</dd></dl>${safeContent ? `<div style="margin:18px 0;padding:14px;background:#f8f9fc;border-radius:10px;white-space:pre-wrap;line-height:1.6">${safeContent}</div>` : ''}${postLink}${dashboardLink}<p style="margin:24px 0 0;color:#98a0b2;font-size:12px">This notification was sent by ${escapeHtml(BRANDING.displayName)}.</p></div></body></html>`;
  const text = [
    `${BRANDING.displayName} — Google Business Profile post published`,
    '',
    'Google confirmed the publication successfully.',
    `Business: ${businessName || 'Business'}`,
    `Location: ${locationName || 'Google Business Profile location'}`,
    `Post title: ${postTitle || 'Google Business Profile post'}`,
    `Post type: ${postType || 'Google Business Profile post'}`,
    `Published: ${formatPublicationDate(publishedAt, timezone)} (${safeTimezone(timezone)})`,
    'Status: Published',
    ...(postContent ? ['', postContent] : []),
    ...(validPostUrl ? ['', `View the published post: ${validPostUrl}`] : []),
    ...(validDashboardUrl ? ['', `Open the ${BRANDING.displayName} dashboard: ${validDashboardUrl}`] : []),
  ].join('\n');
  return { html, text };
}

export async function sendPostPublishedEmail({ config = readResendConfig(), recipientEmail, businessName, locationName, postTitle, postContent, postType, publishedAt, timezone, postUrl, dashboardUrl, fetchImpl = globalThis.fetch, idempotencyKey }) {
  const to = normalizeRecipientEmail(recipientEmail);
  if (!config) throw Object.assign(new Error('Resend email configuration is missing.'), { code: 'resend_not_configured', retryable: false });
  if (!to) throw Object.assign(new Error('A valid post notification recipient is required.'), { code: 'post_email_recipient_missing', retryable: false });
  if (typeof fetchImpl !== 'function') throw Object.assign(new Error('Email transport is unavailable.'), { code: 'email_transport_unavailable', retryable: true });
  const providerFetch = fetchImpl;
  const request = async (...args) => {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timeout = controller ? setTimeout(() => controller.abort(), 30_000) : null;
    try {
      const [url, options = {}] = args;
      return await providerFetch(url, controller ? { ...options, signal: controller.signal } : options);
    } catch { throw Object.assign(new Error('The email provider request outcome is uncertain.'), { code: 'resend_transport_error', retryable: true }); }
    finally { if (timeout) clearTimeout(timeout); }
  };
  const content = buildPostPublishedEmail({ businessName, locationName, postTitle, postContent, postType, publishedAt, timezone, postUrl, dashboardUrl });
  const requestBody = JSON.stringify({ from: `${config.fromName} <${config.fromEmail}>`, to: [to], subject: `${BRANDING.displayName} — Your Google Business Profile Post Has Been Published`, html: content.html, text: content.text });
  const providerKey = resendIdempotencyKey(idempotencyKey, requestBody);
  const response = await request('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json', ...(providerKey ? { 'Idempotency-Key': providerKey } : {}) }, body: requestBody });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.id) throw Object.assign(new Error(String(body.message ?? 'Resend rejected the post publication email.').slice(0, 240)), { code: response.status === 429 ? 'resend_rate_limited' : 'resend_rejected', status: response.status, retryable: response.status >= 500 || response.status === 429 });
  return { messageId: body.id };
}

const safeFailureReason = (error) => String(error?.message ?? error?.code ?? 'post notification delivery failed').replace(/https?:\/\/[^\s]+/gi, '[endpoint]').replace(/bearer\s+[^\s]+/gi, 'Bearer [redacted]').slice(0, 500);
const dashboardUrl = (env = process.env) => {
  try { return safeHttpUrl(new URL('/dashboard', String(env.FRONTEND_URL ?? '').trim()).href); } catch { return ''; }
};
const identity = (input) => ({
  workspace: input.workspaceId ?? input.workspace,
  eventKey: String(input.eventKey || (input.operationId ? `operation:${input.operationId}` : '')),
  publicationOperation: input.operationId,
  googleConnection: input.googleConnection ?? input.connectionId,
  accountId: input.accountId ? String(input.accountId).split('/').at(-1) : undefined,
  locationId: input.locationId ? String(input.locationId).split('/').at(-1) : undefined,
  googlePostId: input.googlePostId,
  publishedAt: input.publishedAt,
  timezone: input.timezone,
});

async function writeSkipped(model, values, status, reasonCode) {
  return model.findOneAndUpdate(
    { workspace: values.workspace, eventKey: values.eventKey },
    { $set: { ...values, status, failureReason: reasonCode, deliveryLeaseUntil: null }, $setOnInsert: { attemptCount: 0 } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  ).lean();
}

export async function deliverPostPublishedEmailNotification(input, dependencies = {}) {
  const model = dependencies.notificationModel ?? GooglePostPublishedEmailNotification;
  const settingsModel = dependencies.settingsModel ?? MonthlyReportSettings;
  const businessModel = dependencies.businessModel ?? Business;
  const linkModel = dependencies.linkModel ?? GoogleLocationLink;
  const logger = dependencies.logger ?? console;
  const values = identity(input);
  if (!values.workspace || !values.eventKey) return { status: 'SKIPPED', reasonCode: 'notification_identity_missing' };
  if (input.publicationStatus !== 'PUBLISHED') return { status: 'SKIPPED', reasonCode: 'publication_not_successful' };
  const existing = await model.findOne({ workspace: values.workspace, eventKey: values.eventKey }).lean();
  if (existing && TERMINAL_STATUSES.has(existing.status)) return { status: existing.status, notificationId: existing._id, reasonCode: 'notification_already_final' };
  const now = new Date(input.now ?? Date.now());
  if (existing?.status === 'SENDING' && existing.deliveryLeaseUntil && new Date(existing.deliveryLeaseUntil) > now) return { status: 'PROCESSING', notificationId: existing._id, reasonCode: 'notification_delivery_in_progress' };
  const settings = await settingsModel.findOne({ workspace: values.workspace }).lean();
  if (settings?.postPublishedEmailEnabled !== true) {
    const skipped = await writeSkipped(model, values, 'SKIPPED_DISABLED', 'post_notifications_disabled');
    return { status: 'SKIPPED_DISABLED', notificationId: skipped?._id, reasonCode: 'post_notifications_disabled' };
  }
  const recipientEmail = normalizeRecipientEmail(settings.recipientEmail);
  if (!recipientEmail) {
    const skipped = await writeSkipped(model, { ...values, recipientEmail: '' }, 'SKIPPED_RECIPIENT_MISSING', 'post_notification_recipient_missing');
    return { status: 'SKIPPED_RECIPIENT_MISSING', notificationId: skipped?._id, reasonCode: 'post_notification_recipient_missing' };
  }
  const leaseUntil = new Date(now.getTime() + LEASE_MS);
  let claimed;
  try {
    claimed = await model.findOneAndUpdate(
      { workspace: values.workspace, eventKey: values.eventKey, $or: [{ status: { $nin: ['SENDING', 'SENT', 'SKIPPED_DISABLED', 'SKIPPED_RECIPIENT_MISSING'] } }, { deliveryLeaseUntil: { $lte: now } }, { deliveryLeaseUntil: { $exists: false } }] },
      { $set: { ...values, recipientEmail, status: 'SENDING', lastAttemptAt: now, deliveryLeaseUntil: leaseUntil }, $inc: { attemptCount: 1 } },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    ).lean();
  } catch (error) {
    if (error?.code === 11000) return { status: 'PROCESSING', reasonCode: 'notification_claim_race' };
    throw error;
  }
  if (!claimed) return { status: 'PROCESSING', reasonCode: 'notification_claim_lost' };
  const [business, link] = await Promise.all([
    businessModel.findById(values.workspace).select('businessName').lean(),
    values.accountId && values.locationId ? linkModel.findOne({ workspace: values.workspace, ...(values.googleConnection ? { googleConnection: values.googleConnection } : {}), accountResource: `accounts/${values.accountId}`, locationResource: `accounts/${values.accountId}/locations/${values.locationId}`, status: 'linked' }).select('displayName').lean() : null,
  ]);
  const post = normalizedPost(input);
  const timezone = safeTimezone(input.timezone || settings.timezone || DEFAULT_TIMEZONE);
  try {
    const sent = await (dependencies.emailSender ?? sendPostPublishedEmail)({ config: dependencies.resendConfig ?? readResendConfig(), recipientEmail, businessName: business?.businessName || 'Business', locationName: link?.displayName || 'Google Business Profile location', postTitle: post.title, postContent: post.content, postType: post.postType, publishedAt: values.publishedAt || now, timezone, postUrl: post.postUrl, dashboardUrl: dependencies.dashboardUrl ?? dashboardUrl(dependencies.env), fetchImpl: dependencies.fetchImpl, idempotencyKey: `gmbot-post-published:${values.workspace}:${values.eventKey}` });
    await model.updateOne({ _id: claimed._id, status: 'SENDING' }, { $set: { status: 'SENT', resendMessageId: sent.messageId, sentAt: new Date(), failureReason: null }, $unset: { deliveryLeaseUntil: 1 } });
    logger.info?.('Post published email notification sent', { workspace: String(values.workspace), eventKey: values.eventKey, notificationId: String(claimed._id), status: 'SENT' });
    return { status: 'SENT', notificationId: claimed._id, messageId: sent.messageId };
  } catch (error) {
    const reason = safeFailureReason(error);
    await model.updateOne({ _id: claimed._id, status: 'SENDING' }, { $set: { status: 'FAILED', failedAt: new Date(), failureReason: reason }, $unset: { deliveryLeaseUntil: 1 } }).catch(() => {});
    logger.warn?.('Post published email notification failed', { workspace: String(values.workspace), eventKey: values.eventKey, notificationId: String(claimed._id), status: 'FAILED', code: error?.code ?? 'post_email_failed', retryable: Boolean(error?.retryable) });
    if (error?.retryable) throw error;
    return { status: 'FAILED', notificationId: claimed._id, reasonCode: error?.code ?? 'post_email_failed' };
  }
}

export async function queueOrDeliverPostPublishedEmail(input, dependencies = {}) {
  const enqueue = dependencies.enqueue;
  if (enqueue) {
    try {
      const job = await enqueue(input);
      if (job) return { status: 'QUEUED', jobId: job.id };
    } catch (error) {
      dependencies.logger?.warn?.('Post published email queue unavailable; attempting direct delivery', { workspace: String(input.workspaceId ?? input.workspace), code: error?.code ?? 'queue_unavailable' });
    }
  }
  try { return await (dependencies.deliver ?? deliverPostPublishedEmailNotification)(input, dependencies); }
  catch (error) { dependencies.logger?.warn?.('Post published email direct delivery failed', { workspace: String(input.workspaceId ?? input.workspace), code: error?.code ?? 'post_email_failed', retryable: Boolean(error?.retryable) }); return { status: 'FAILED', reasonCode: error?.code ?? 'post_email_failed' }; }
}
