import test from 'node:test';
import assert from 'node:assert/strict';
import { createOAuthController } from '../controllers/oauthController.js';

test('authorize maps standard OAuth query parameters to service input', async () => {
  let received;
  let cookie;

  const controller = createOAuthController({
    oauthService: {
      beginAuthorization: async (input) => {
        received = input;
        return { transaction: 'test-transaction' };
      },
    },
    config: { issuer: 'https://technovahub-business-api.onrender.com' },
    clientOrigin: 'https://technova-hub-business.vercel.app',
  });

  const req = {
    query: {
      response_type: 'code',
      client_id: 'chatgpt-gmbot-test',
      redirect_uri: 'https://chatgpt.com/connector/oauth/test',
      scope: 'gmbot:media.upload',
      state: 'test-state',
      code_challenge: 'test-challenge',
      code_challenge_method: 'S256',
      resource: 'https://gmbot-image-mcp-server.onrender.com',
    },
  };

  const res = {
    cookie: (...args) => { cookie = args; return res; },
    redirect: (url) => { res.redirectedTo = url; return res; },
    status: (code) => { res.statusCode = code; return res; },
    json: (body) => { res.body = body; return res; },
  };

  await controller.authorize(req, res);

  assert.equal(received.clientId, req.query.client_id);
  assert.equal(received.redirectUri, req.query.redirect_uri);
  assert.equal(received.responseType, req.query.response_type);
  assert.equal(received.scope, req.query.scope);
  assert.equal(received.state, req.query.state);
  assert.equal(received.codeChallenge, req.query.code_challenge);
  assert.equal(received.codeChallengeMethod, req.query.code_challenge_method);
  assert.equal(received.resource, req.query.resource);
  assert.equal(typeof received.browserBinding, 'string');
  assert.ok(received.browserBinding.length > 0);
  assert.ok(cookie);
  assert.equal(
    new URL(res.redirectedTo).searchParams.get('transaction'),
    'test-transaction'
  );
});
