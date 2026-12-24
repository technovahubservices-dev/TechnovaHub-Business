import { MCP_UPLOAD_SCOPE } from '../services/oauthService.js';

export function createMcpAuth(oauthService) {
  return async (req, res, next) => {
    const token = /^Bearer\s+([^\s]+)$/i.exec(req.get('Authorization') ?? '')?.[1];
    if (!token || !oauthService) return res.set('WWW-Authenticate', 'Bearer').status(401).json({ error: 'Authentication required.' });
    try {
      req.mcp = await oauthService.authenticateAccessToken(token, MCP_UPLOAD_SCOPE);
      req.user = req.mcp.user;
      return next();
    } catch {
      return res.set('WWW-Authenticate', 'Bearer').status(401).json({ error: 'Authentication required.' });
    }
  };
}
