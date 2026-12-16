import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import dns from 'node:dns/promises';
import https from 'node:https';
import { safeUrl, createSeoAuditController } from '../controllers/seoAuditController.js';
import { createSeoAuditControllerComplete } from '../controllers/seoAuditControllerComplete.js';
import { extractSameOriginLinks, isPublicAddress, publicRequest, safePublicUrl } from '../services/seoCrawlerService.js';

test('SEO URL validation rejects private IPv4, IPv6 and non-HTTPS targets', async () => {
  await assert.rejects(() => safeUrl('http://example.com'), /public HTTPS/);
  await assert.rejects(() => safeUrl('https://127.0.0.1/'), /public HTTPS/);
  await assert.rejects(() => safeUrl('https://[::1]/'), /public HTTPS/);
  await assert.rejects(() => safeUrl('not-a-url'), /valid HTTPS/);
});

test('SEO audit returns a safe validation error without fetching malformed input', async () => {
  let fetched = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetched = true; throw new Error('unexpected fetch'); };
  try {
    const controller = createSeoAuditController({});
    const response = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
    await controller.run({ body: { url: 'file:///etc/passwd' }, workspace: { workspace: { _id: 'workspace-1' } } }, response);
    assert.equal(response.statusCode, 400);
    assert.equal(response.body.code, 'invalid_audit_url');
    assert.equal(fetched, false);
  } finally { globalThis.fetch = originalFetch; }
});

test('SEO crawler keeps only deduplicated same-origin HTTPS links', () => {
  const links = extractSameOriginLinks('<a href="/about#team">About</a><a href="https://example.com/contact">Contact</a><a href="http://example.com/no">No</a><a href="https://other.example/no">Other</a>', new URL('https://example.com/'));
  assert.deepEqual(links, ['https://example.com/about', 'https://example.com/contact']);
});

test('SEO audit details and comparison remain workspace and location scoped', async () => {
  const records = [
    { _id: 'audit-1', workspace: 'workspace-1', locationId: 'location-1', url: 'https://example.com', findings: [{ code: 'missing_title', severity: 'ERROR', message: 'Title missing' }] },
    { _id: 'audit-2', workspace: 'workspace-1', locationId: 'location-1', url: 'https://example.com', findings: [{ code: 'missing_description', severity: 'WARNING', message: 'Description missing' }] },
    { _id: 'audit-other', workspace: 'workspace-2', locationId: 'location-1', url: 'https://example.com', findings: [] },
  ];
  const model = { findOne: (query) => ({ lean: async () => records.find((item) => String(item._id) === String(query._id) && String(item.workspace) === String(query.workspace)) || null }) };
  const controller = createSeoAuditController(model);
  const req = { workspace: { workspace: { _id: 'workspace-1' }, role: 'staff', locationIds: ['location-1'] }, params: { id: 'audit-1' }, query: {} };
  const response = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } });
  const detail = response(); await controller.get(req, detail); assert.equal(detail.statusCode, 200); assert.equal(detail.body.audit._id, 'audit-1');
  const denied = response(); await controller.get({ ...req, params: { id: 'audit-other' } }, denied); assert.equal(denied.statusCode, 404);
  const compared = response(); await controller.compare({ ...req, query: { leftId: 'audit-1', rightId: 'audit-2' } }, compared); assert.equal(compared.statusCode, 200); assert.equal(compared.body.comparison.new.length, 1); assert.equal(compared.body.comparison.resolved.length, 1);
  const invalid = response(); await controller.compare({ ...req, query: { leftId: 'audit-1', rightId: 'audit-other' } }, invalid); assert.equal(invalid.statusCode, 400);
});

test('SEO location access denies an empty assignment for non-owner members', async () => {
  const model = { findOne: () => ({ lean: async () => ({ _id: 'audit-1', workspace: 'workspace-1', locationId: 'location-1', url: 'https://example.com', findings: [] }) }) };
  const controller = createSeoAuditControllerComplete(model);
  const response = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
  await controller.get({ workspace: { workspace: { _id: 'workspace-1' }, role: 'staff', locationIds: [] }, params: { id: 'audit-1' } }, response);
  assert.equal(response.statusCode, 404);
});

test('active SEO crawler rejects private, mapped, reserved and non-public addresses', async () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '192.0.0.1', '198.51.100.1', '240.0.0.1', '::1', '::ffff:172.16.0.1', 'fc00::1', 'fe80::1', '100::1', '3fff::1', '2001:db8::1']) {
    assert.equal(isPublicAddress(address), false, `expected ${address} to be rejected`);
  }
  assert.equal(isPublicAddress('93.184.216.34'), true);
  await assert.rejects(() => safePublicUrl('https://[::ffff:172.16.0.1]/'), /public HTTPS|non-public/);
  await assert.rejects(() => safePublicUrl('https://192.0.0.1/'), /public HTTPS|non-public/);
});

test('active crawler pins the validated DNS address for the actual HTTPS request', async (t) => {
  t.mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
  let requestOptions;
  t.mock.method(https, 'request', (options, callback) => {
    requestOptions = options;
    const response = new EventEmitter();
    response.statusCode = 200;
    response.headers = { 'content-type': 'text/html' };
    const request = new EventEmitter();
    request.end = () => queueMicrotask(() => { callback(response); response.emit('data', Buffer.from('<html>ok</html>')); response.emit('end'); });
    return request;
  });
  const result = await publicRequest(new URL('https://example.com/'), { timeoutMs: 1000, maxBytes: 1000 });
  assert.equal(result.status, 200);
  assert.equal(requestOptions.hostname, '93.184.216.34');
  assert.equal(requestOptions.servername, 'example.com');
});

test('active crawler never opens a request when DNS returns a non-public address', async (t) => {
  t.mock.method(dns, 'lookup', async () => [{ address: '192.168.1.10', family: 4 }]);
  let opened = false;
  t.mock.method(https, 'request', () => { opened = true; throw new Error('request must not open'); });
  await assert.rejects(() => publicRequest(new URL('https://example.com/'), { timeoutMs: 1000, maxBytes: 1000 }), /non-public/);
  assert.equal(opened, false);
});
