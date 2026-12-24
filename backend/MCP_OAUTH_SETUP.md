# GMBOT MCP OAuth setup

OAuth is disabled unless `MCP_OAUTH_ENABLED=true`.

The authorization server is the TechnovaHub backend. It uses OAuth 2.1
authorization code flow with PKCE S256. Access and refresh tokens are opaque,
random values; only HMAC hashes are stored in MongoDB. Refresh tokens rotate,
and reuse revokes the whole token family.

Endpoints:

- `GET /.well-known/oauth-authorization-server`
- `GET /.well-known/oauth-protected-resource`
- `GET /.well-known/oauth-protected-resource/mcp`
- `GET /api/oauth/authorize`
- `POST /api/oauth/authorize/approve`
- `POST /api/oauth/token`
- `POST /api/oauth/revoke`
- `GET /api/mcp/auth/session`
- `POST /api/mcp/google-post-media/single`

Register the exact ChatGPT redirect URIs before enabling OAuth. Do not invent or
wildcard redirect URIs. Set `MCP_OAUTH_CLIENT_ID`, `MCP_OAUTH_CLIENT_NAME` and
the comma-separated `MCP_OAUTH_REDIRECT_URIS` values, then run the registration
script manually:

```text
npm run register:mcp-oauth-client
```

The script only registers the client and does not issue tokens or upload media.
OAuth must be staged with two separate users and workspaces before enabling it
in production.
