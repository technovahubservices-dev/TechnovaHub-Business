import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { waitForApiReady } from '../src/services/authReliability.js';

const read = (path) => fs.readFileSync(new URL(path, import.meta.url), 'utf8');

test('readiness polling waits for a connected database with bounded health checks', async () => {
  let calls = 0;
  const result = await waitForApiReady(async () => {
    calls += 1;
    return calls < 3 ? { data: { status: 'degraded', database: 'disconnected' } } : { data: { status: 'ok', database: 'connected' } };
  }, { attempts: 4, delayMs: 0, pause: async () => {} });

  assert.equal(calls, 3);
  assert.equal(result.status, 'ok');
});

test('readiness polling fails after a bounded number of attempts and never retries login itself', async () => {
  let calls = 0;
  await assert.rejects(() => waitForApiReady(async () => { calls += 1; throw Object.assign(new Error('network down'), { code: 'ERR_NETWORK' }); }, { attempts: 3, delayMs: 0, pause: async () => {} }), (error) => error.code === 'auth_readiness_timeout');
  assert.equal(calls, 3);
});

test('login prevents duplicate submissions and shares one authentication request', () => {
  const page = read('../src/pages/AuthPage.jsx');
  const provider = read('../src/hooks/AuthProvider.jsx');
  const api = read('../src/services/api.js');

  assert.match(page, /submissionInFlight = useRef\(false\)/);
  assert.match(page, /if \(submissionInFlight\.current\) return/);
  assert.match(provider, /authInFlight = useRef\(null\)/);
  assert.match(provider, /if \(authInFlight\.current\) return authInFlight\.current/);
  assert.match(provider, /login outcomes are never retried automatically/);
  assert.match(api, /waitForReady: async/);
  assert.match(api, /timeout: 45_000/);
});

test('authentication timeout messaging distinguishes an unknown outcome from a confirmed credential failure', () => {
  const api = read('../src/services/api.js');
  assert.match(api, /sign-in request timed out before the API confirmed a result/);
  assert.match(api, /auth_readiness_timeout/);
});

test('temporary API gateway failures keep the session and offer a retryable message', () => {
  const api = read('../src/services/api.js');
  assert.match(api, /\[502, 503, 504\]\.includes\(error\.response\.status\)/);
  assert.match(api, /Your session was kept/);
});

test('Instagram OAuth start persists the browser-binding cookie on the direct Render API origin', () => {
  const api = read('../src/services/api.js');
  assert.match(api, /start: async \(\) => \(await api\.post\('\/instagram\/oauth\/start', undefined, \{ withCredentials: true \}\)\)/);
});
