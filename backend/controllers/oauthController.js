import { randomBytes } from 'node:crypto';

export function createOAuthController({ oauthService, config, clientOrigin }) {
  const secure = /^https:\/\//i.test(config.issuer);
  const cookieName = secure ? '__Host-technovahub-mcp-oauth' : 'technovahub-mcp-oauth';
  const cookieOptions = {
    httpOnly: true,
    secure: /^https:\/\//i.test(config.issuer),
    sameSite: secure ? 'none' : 'lax',
    path: '/',
  };
  const fail = (res, error) => res.status(error?.status >= 400 && error.status < 500 ? error.status : 400).json({ error: error?.status === 403 ? error.message : 'OAuth request rejected.', code: error?.code || 'oauth_request_rejected' });

  return {
    metadata: (_req, res) => res.json({
      issuer: config.issuer,
      authorization_endpoint: `${config.issuer}/api/oauth/authorize`,
      token_endpoint: `${config.issuer}/api/oauth/token`,
      revocation_endpoint: `${config.issuer}/api/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: ['gmbot:media.upload'],
      token_endpoint_auth_methods_supported: ['none'],
    }),
    protectedResourceMetadata: (_req, res) => res.json({
      resource: config.resourceUri,
      authorization_servers: [config.issuer],
      scopes_supported: ['gmbot:media.upload'],
      bearer_methods_supported: ['header'],
    }),
    authorize: async (req, res) => {
      if (!oauthService) return res.status(404).json({ error: 'OAuth is disabled.' });
      try {
        const browserBinding = randomBytes(32).toString('base64url');
        res.cookie(cookieName, browserBinding, cookieOptions);
        const result = await oauthService.beginAuthorization({
          clientId: req.query.client_id,
          redirectUri: req.query.redirect_uri,
          responseType: req.query.response_type,
          scope: req.query.scope,
          state: req.query.state,
          codeChallenge: req.query.code_challenge,
          codeChallengeMethod: req.query.code_challenge_method,
          resource: req.query.resource,
          browserBinding,
        });
        const target = new URL('/oauth/consent', clientOrigin);
        target.searchParams.set('transaction', result.transaction);
        return res.redirect(target.toString());
      } catch (error) {
        return fail(res, error);
      }
    },
    approve: async (req, res) => {
      try {
        const redirectUrl = await oauthService.approveAuthorization({ transaction: req.body?.transaction, browserBinding: req.cookies?.[cookieName], userId: req.user._id, workspaceId: req.body?.workspaceId });
        res.clearCookie(cookieName, cookieOptions);
        return res.json({ redirectUrl });
      } catch (error) {
        return fail(res, error);
      }
    },
    token: async (req, res) => {
      try {
        const body = req.body || {};
        let result;
        if (body.grant_type === 'authorization_code') result = await oauthService.exchangeCode({ code: body.code, clientId: body.client_id, redirectUri: body.redirect_uri, codeVerifier: body.code_verifier });
        else if (body.grant_type === 'refresh_token') result = await oauthService.refresh(body.refresh_token, body.client_id);
        else throw Object.assign(new Error('Unsupported grant type.'), { status: 400, code: 'unsupported_grant_type' });
        return res.json(result);
      } catch (error) {
        return res.status(error?.status === 401 ? 401 : 400).json({ error: error?.code || 'invalid_grant', error_description: 'The OAuth request could not be completed.' });
      }
    },
    revoke: async (req, res) => {
      try { await oauthService.revoke(req.body?.token); return res.status(200).json({ revoked: true }); } catch { return res.status(200).json({ revoked: true }); }
    },
  };
}
