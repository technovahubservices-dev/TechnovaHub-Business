import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPostPublishedEmail, deliverPostPublishedEmailNotification, sendPostPublishedEmail } from '../services/postPublishedEmailService.js';
import { createMonthlyReportController } from '../controllers/monthlyReportController.js';
import { postPublishedEmailJobId } from '../services/jobQueue.js';

const workspace = '507f1f77bcf86cd799439011';
const connection = '507f1f77bcf86cd799439012';

const chain = (value) => ({ lean: async () => value, select() { return this; } });

function dependencies({ settings = { postPublishedEmailEnabled: true, recipientEmail: 'owner@example.com', timezone: 'Asia/Kolkata' }, existing = null, claimed = { _id: 'notification-1' }, emailSender = async () => ({ messageId: 'resend-1' }), onUpdate = () => {} } = {}) {
  const calls = { settings: [], notificationFind: [], notificationClaim: [], updates: [], email: [] };
  const notificationModel = {
    findOne: (filter) => { calls.notificationFind.push(filter); return chain(existing); },
    findOneAndUpdate: (filter, update) => { calls.notificationClaim.push({ filter, update }); return chain(claimed); },
    updateOne: (filter, update) => { calls.updates.push({ filter, update }); onUpdate(filter, update); return Promise.resolve({ matchedCount: 1 }); },
  };
  const email = async (input) => { calls.email.push(input); return emailSender(input); };
  return {
    calls,
    notificationModel,
    settingsModel: { findOne: (filter) => { calls.settings.push(filter); return chain(settings); } },
    businessModel: { findById: (id) => ({ select: () => { calls.businessId = id; return chain({ businessName: 'Demo Business' }); } }) },
    linkModel: { findOne: (filter) => ({ select: () => { calls.locationFilter = filter; return chain({ displayName: 'Main Location' }); } }) },
    emailSender: email,
    dashboardUrl: 'https://app.example.test/dashboard',
    logger: { info() {}, warn() {} },
  };
}

const publishedInput = { workspaceId: workspace, eventKey: 'operation:operation-1', operationId: 'operation-1', googleConnection: connection, accountId: '123', locationId: '456', googlePostId: 'accounts/123/locations/456/localPosts/789', publicationStatus: 'PUBLISHED', publishedAt: '2026-12-19T06:30:00.000Z', timezone: 'Asia/Kolkata', post: { title: 'Holiday offer', content: 'Visit us this week.', topicType: 'OFFER' } };

test('published email template contains GMBOT details, timezone, dashboard link and text fallback', () => {
  const email = buildPostPublishedEmail({ businessName: '<Demo>', locationName: 'Main & Branch', postTitle: 'Holiday offer', postContent: 'Visit us', postType: 'Offer', publishedAt: '2026-12-19T06:30:00.000Z', timezone: 'Asia/Kolkata', dashboardUrl: 'https://app.example.test/dashboard' });
  assert.match(email.html, /GMBOT/);
  assert.match(email.html, /&lt;Demo&gt;/);
  assert.match(email.html, /Main &amp; Branch/);
  assert.match(email.html, /Asia\/Kolkata/);
  assert.match(email.html, /https:\/\/app\.example\.test\/dashboard/);
  assert.match(email.text, /Status: Published/);
});

test('successful publication sends exactly one email and records SENT', async () => {
  const deps = dependencies();
  const result = await deliverPostPublishedEmailNotification(publishedInput, deps);
  assert.equal(result.status, 'SENT');
  assert.equal(deps.calls.email.length, 1);
  assert.equal(deps.calls.email[0].recipientEmail, 'owner@example.com');
  assert.equal(deps.calls.email[0].postType, 'Offer');
  assert.equal(deps.calls.updates.at(-1).update.$set.status, 'SENT');
});

test('disabled notifications and missing recipients are persisted as skips without sending', async () => {
  const disabled = dependencies({ settings: { postPublishedEmailEnabled: false, recipientEmail: 'owner@example.com' } });
  assert.equal((await deliverPostPublishedEmailNotification(publishedInput, disabled)).status, 'SKIPPED_DISABLED');
  assert.equal(disabled.calls.email.length, 0);
  assert.equal(disabled.calls.notificationClaim[0].update.$set.status, 'SKIPPED_DISABLED');

  const missing = dependencies({ settings: { postPublishedEmailEnabled: true, recipientEmail: '' } });
  assert.equal((await deliverPostPublishedEmailNotification(publishedInput, missing)).status, 'SKIPPED_RECIPIENT_MISSING');
  assert.equal(missing.calls.email.length, 0);
  assert.equal(missing.calls.notificationClaim[0].update.$set.status, 'SKIPPED_RECIPIENT_MISSING');
});

test('failed or pending publication states cannot trigger an email', async () => {
  for (const status of ['FAILED', 'PENDING', 'QUEUED', 'SCHEDULED']) {
    const deps = dependencies();
    const result = await deliverPostPublishedEmailNotification({ ...publishedInput, publicationStatus: status }, deps);
    assert.equal(result.status, 'SKIPPED');
    assert.equal(result.reasonCode, 'publication_not_successful');
    assert.equal(deps.calls.email.length, 0);
    assert.equal(deps.calls.notificationFind.length, 0);
  }
});

test('repeated publication events do not resend a SENT notification', async () => {
  const deps = dependencies({ existing: { _id: 'notification-1', status: 'SENT' } });
  const result = await deliverPostPublishedEmailNotification(publishedInput, deps);
  assert.equal(result.status, 'SENT');
  assert.equal(result.reasonCode, 'notification_already_final');
  assert.equal(deps.calls.email.length, 0);
  assert.equal(deps.calls.notificationClaim.length, 0);
});

test('a failed delivery can be safely retried without republishing', async () => {
  let attempt = 0;
  const deps = dependencies({ existing: { _id: 'notification-1', status: 'FAILED' }, emailSender: async () => { attempt += 1; return { messageId: `resend-${attempt}` }; } });
  const result = await deliverPostPublishedEmailNotification(publishedInput, deps);
  assert.equal(result.status, 'SENT');
  assert.equal(attempt, 1);
  assert.equal(deps.calls.notificationClaim[0].filter.eventKey, publishedInput.eventKey);
  assert.equal(deps.calls.updates.at(-1).filter.status, 'SENDING');
});

test('email delivery errors update only the notification record and never the publication state', async () => {
  const deps = dependencies({ emailSender: async () => { throw Object.assign(new Error('Resend unavailable'), { code: 'resend_rejected', retryable: false }); } });
  const result = await deliverPostPublishedEmailNotification(publishedInput, deps);
  assert.equal(result.status, 'FAILED');
  assert.equal(deps.calls.updates.at(-1).update.$set.status, 'FAILED');
  assert.equal(deps.calls.updates.some(({ update }) => update.$set?.publicationStatus), false);
});

test('notification records and settings queries stay scoped to the publishing workspace and location', async () => {
  const deps = dependencies();
  await deliverPostPublishedEmailNotification(publishedInput, deps);
  assert.equal(deps.calls.settings[0].workspace, workspace);
  assert.equal(deps.calls.notificationFind[0].workspace, workspace);
  assert.equal(deps.calls.locationFilter.workspace, workspace);
  assert.equal(deps.calls.locationFilter.googleConnection, connection);
  assert.equal(deps.calls.locationFilter.accountResource, 'accounts/123');
  assert.equal(deps.calls.locationFilter.locationResource, 'accounts/123/locations/456');
});

test('invalid recipients are rejected before the Resend request', async () => {
  let called = false;
  await assert.rejects(() => sendPostPublishedEmail({ config: { apiKey: 'secret-test-key', fromEmail: 'reports@example.com', fromName: 'GMBOT' }, recipientEmail: 'not-an-email', fetchImpl: async () => { called = true; return {}; } }), (error) => error.code === 'post_email_recipient_missing');
  assert.equal(called, false);
});

test('post notification queue identity is deterministic per workspace and publication event', () => {
  assert.equal(postPublishedEmailJobId({ workspace, eventKey: 'operation:1' }), postPublishedEmailJobId({ workspace, eventKey: 'operation:1' }));
  assert.notEqual(postPublishedEmailJobId({ workspace, eventKey: 'operation:1' }), postPublishedEmailJobId({ workspace, eventKey: 'operation:2' }));
});

test('post notification settings reuse the existing monthly recipient and validate email input', async () => {
  const response = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } });
  const request = (body) => ({ body, user: { _id: '507f1f77bcf86cd799439014' }, workspace: { workspace: { _id: workspace } } });
  let update;
  const controller = createMonthlyReportController({ settingsModel: { findOneAndUpdate: (_filter, value) => { update = value; return chain({ enabled: false, recipientEmail: 'owner@example.com', timezone: 'Asia/Kolkata', postPublishedEmailEnabled: true }); } } });
  const invalid = response();
  await controller.updatePostPublishedEmailSettings(request({ enabled: true, recipientEmail: 'invalid' }), invalid);
  assert.equal(invalid.statusCode, 400);
  const valid = response();
  await controller.updatePostPublishedEmailSettings(request({ enabled: true, recipientEmail: ' Owner@Example.COM ' }), valid);
  assert.equal(valid.statusCode, 200);
  assert.equal(update.$set.recipientEmail, 'owner@example.com');
  assert.equal(update.$set.postPublishedEmailEnabled, true);
  assert.equal(valid.body.settings.postPublishedEmailEnabled, true);
});
