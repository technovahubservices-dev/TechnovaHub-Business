import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import test from 'node:test';
import MediaAsset from '../models/MediaAsset.js';
import { createMediaController, validateUploadedImage } from '../controllers/mediaController.js';
import { mediaUrlTtlSeconds, putObject, signedUrl, validSignature, validateMediaStorageConfig } from '../services/mediaStorage.js';

const response = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } });
const request = (file) => ({ file, user: { _id: 'user-1' }, workspace: { workspace: { _id: 'workspace-1' } } });

test('media validation accepts JPEG, PNG and WebP and rejects unsupported or oversized files', () => {
  for (const type of ['image/jpeg', 'image/png', 'image/webp']) assert.equal(validateUploadedImage({ mimetype: type, size: 100 }, { format: type.slice(6) === 'jpeg' ? 'jpeg' : type.slice(6) }), null);
  assert.match(validateUploadedImage({ mimetype: 'image/gif', size: 100 }, { format: 'gif' }).error, /JPEG/);
  assert.match(validateUploadedImage({ mimetype: 'image/png', size: 6 * 1024 * 1024 }, { format: 'png' }).error, /5 MB/);
  assert.match(validateUploadedImage({ mimetype: 'image/png', size: 100 }, { format: 'gif' }).error, /Invalid image/);
});

test('direct upload validates content, returns an HTTPS URL and preserves workspace ownership', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'technovahub-media-'));
  const previous = { dir: process.env.MEDIA_STORAGE_DIR, base: process.env.MEDIA_PUBLIC_BASE_URL, secret: process.env.MEDIA_SIGNING_SECRET };
  process.env.MEDIA_STORAGE_DIR = directory;
  process.env.MEDIA_PUBLIC_BASE_URL = 'https://api.example.test';
  process.env.MEDIA_SIGNING_SECRET = 'x'.repeat(32);
  t.after(async () => { await rm(directory, { recursive: true, force: true }); for (const [key, value] of Object.entries({ MEDIA_STORAGE_DIR: previous.dir, MEDIA_PUBLIC_BASE_URL: previous.base, MEDIA_SIGNING_SECRET: previous.secret })) value === undefined ? delete process.env[key] : process.env[key] = value; });
  const buffer = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#7654ec' } }).webp().toBuffer();
  const created = [];
  t.mock.method(MediaAsset, 'create', async (row) => { created.push(row); return { toObject: () => row }; });
  const res = response();
  await createMediaController().upload(request({ originalname: '../safe.webp', mimetype: 'image/webp', size: buffer.length, buffer }), res);
  assert.equal(res.statusCode, 201);
  assert.match(res.body.media.url, /^https:\/\/api\.example\.test\/api\/media\/file\?/);
  assert.equal(created[0].workspace, 'workspace-1');
  assert.match(created[0].objectKey, /^workspace-1\//);
});

test('invalid image content is rejected before storage', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'technovahub-media-invalid-'));
  const previous = { dir: process.env.MEDIA_STORAGE_DIR, base: process.env.MEDIA_PUBLIC_BASE_URL };
  process.env.MEDIA_STORAGE_DIR = directory; process.env.MEDIA_PUBLIC_BASE_URL = 'https://api.example.test';
  t.after(async () => { await rm(directory, { recursive: true, force: true }); for (const [key, value] of Object.entries({ MEDIA_STORAGE_DIR: previous.dir, MEDIA_PUBLIC_BASE_URL: previous.base })) value === undefined ? delete process.env[key] : process.env[key] = value; });
  const res = response();
  await createMediaController().upload(request({ originalname: 'bad.png', mimetype: 'image/png', size: 4, buffer: Buffer.from('bad') }), res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'media_file_invalid');
});

test('database persistence failure cleans up the already-written object', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'technovahub-media-cleanup-'));
  const previous = { dir: process.env.MEDIA_STORAGE_DIR, base: process.env.MEDIA_PUBLIC_BASE_URL, secret: process.env.MEDIA_SIGNING_SECRET };
  process.env.MEDIA_STORAGE_DIR = directory; process.env.MEDIA_PUBLIC_BASE_URL = 'https://api.example.test'; process.env.MEDIA_SIGNING_SECRET = 'x'.repeat(32);
  t.after(async () => { await rm(directory, { recursive: true, force: true }); for (const [key, value] of Object.entries({ MEDIA_STORAGE_DIR: previous.dir, MEDIA_PUBLIC_BASE_URL: previous.base, MEDIA_SIGNING_SECRET: previous.secret })) value === undefined ? delete process.env[key] : process.env[key] = value; });
  const buffer = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#7654ec' } }).png().toBuffer();
  t.mock.method(MediaAsset, 'create', async () => { throw new Error('database unavailable'); });
  const res = response();
  await createMediaController().upload(request({ originalname: 'cleanup.png', mimetype: 'image/png', size: buffer.length, buffer }), res);
  assert.equal(res.statusCode, 502); assert.equal(res.body.code, 'media_storage_failed'); assert.deepEqual(await readdir(path.join(directory, 'workspace-1')), []);
});

test('signed media URLs remain valid for delayed publication and still expire', (t) => {
  const previous = { dir: process.env.MEDIA_STORAGE_DIR, base: process.env.MEDIA_PUBLIC_BASE_URL, secret: process.env.MEDIA_SIGNING_SECRET, ttl: process.env.MEDIA_URL_TTL_SECONDS };
  process.env.MEDIA_STORAGE_DIR = 'media-test-root'; process.env.MEDIA_PUBLIC_BASE_URL = 'https://api.example.test'; process.env.MEDIA_SIGNING_SECRET = 'x'.repeat(32); process.env.MEDIA_URL_TTL_SECONDS = '31536000';
  t.after(() => { for (const [key, value] of Object.entries({ MEDIA_STORAGE_DIR: previous.dir, MEDIA_PUBLIC_BASE_URL: previous.base, MEDIA_SIGNING_SECRET: previous.secret, MEDIA_URL_TTL_SECONDS: previous.ttl })) value === undefined ? delete process.env[key] : process.env[key] = value; });
  assert.equal(mediaUrlTtlSeconds(), 31536000);
  const url = new URL(signedUrl('workspace-1/media.webp'));
  const expires = Number(url.searchParams.get('expires'));
  assert.ok(expires > Math.floor(Date.now() / 1000) + 86400 * 300);
  assert.equal(validSignature(url.searchParams.get('key'), expires, url.searchParams.get('signature')), true);
  assert.equal(validSignature(url.searchParams.get('key'), Math.floor(Date.now() / 1000) - 1, url.searchParams.get('signature')), false);
  assert.throws(() => mediaUrlTtlSeconds({ MEDIA_URL_TTL_SECONDS: '31536001' }), /between 300 and 31536000/);
});

test('production media storage fails closed without persistent storage and HTTPS origin', () => {
  assert.throws(() => validateMediaStorageConfig({ NODE_ENV: 'production', MEDIA_PUBLIC_BASE_URL: 'https://api.example.test' }), /persistent media storage/);
  assert.throws(() => validateMediaStorageConfig({ NODE_ENV: 'production', MEDIA_STORAGE_DIR: '/var/data/media', MEDIA_PUBLIC_BASE_URL: 'http://api.example.test' }), /HTTPS public API origin/);
});

test('signed media endpoint retrieves the stored image without exposing storage credentials', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'technovahub-media-stream-'));
  const previous = { dir: process.env.MEDIA_STORAGE_DIR, base: process.env.MEDIA_PUBLIC_BASE_URL, secret: process.env.MEDIA_SIGNING_SECRET };
  process.env.MEDIA_STORAGE_DIR = directory; process.env.MEDIA_PUBLIC_BASE_URL = 'https://api.example.test'; process.env.MEDIA_SIGNING_SECRET = 'x'.repeat(32);
  t.after(async () => { await rm(directory, { recursive: true, force: true }); for (const [key, value] of Object.entries({ MEDIA_STORAGE_DIR: previous.dir, MEDIA_PUBLIC_BASE_URL: previous.base, MEDIA_SIGNING_SECRET: previous.secret })) value === undefined ? delete process.env[key] : process.env[key] = value; });
  const key = 'workspace-1/image.png'; const buffer = Buffer.from('image-bytes'); await putObject(key, buffer);
  const url = new URL(signedUrl(key)); const res = { statusCode: 200, body: null, contentType: null, status(code) { this.statusCode = code; return this; }, type(value) { this.contentType = value; return this; }, send(value) { this.body = value; return this; } };
  await createMediaController().file({ query: Object.fromEntries(url.searchParams) }, res);
  assert.equal(res.statusCode, 200); assert.equal(res.contentType, 'image/png'); assert.deepEqual(res.body, buffer);
});
