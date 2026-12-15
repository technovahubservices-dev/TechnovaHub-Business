import test from 'node:test';
import assert from 'node:assert/strict';
import { safeUrl, createSeoAuditController } from '../controllers/seoAuditController.js';
import { createSeoAuditControllerComplete } from '../controllers/seoAuditControllerComplete.js';
import { extractSameOriginLinks } from '../services/seoCrawlerService.js';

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
