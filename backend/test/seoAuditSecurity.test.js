import test from 'node:test';
import assert from 'node:assert/strict';
import { safeUrl, createSeoAuditController } from '../controllers/seoAuditController.js';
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
