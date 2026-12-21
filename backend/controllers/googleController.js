import { STATE_TTL_MS } from '../services/googleConnectionService.js';
import { recordAudit } from '../services/auditService.js';
import mongoose from 'mongoose';

export function createGoogleController(config, service) {
  const cookieName = config.secureCookie ? '__Host-technovahub-google' : 'technovahub-google';
  // Production uses a Vercel frontend and a separate Render API origin. The
  // browser binding must survive that cross-site OAuth round trip. CSRF
  // protection is still provided by the cryptographically random state,
  // its MongoDB hash, expiry, and one-time claim in GoogleConnectionService.
  // Keep Lax for local loopback development where the origins are same-site.
  const cookieOptions = { httpOnly: true, secure: config.secureCookie, sameSite: config.secureCookie ? 'none' : 'lax', path: '/' };

  async function connect(req, res) {
    const connectionId = req.query.connectionId;
    if (connectionId !== undefined && (!mongoose.isObjectIdOrHexString(connectionId))) {
      return res.status(400).json({ error: 'Choose a valid Google connection.' });
    }
    const attempt = await service.start(req.user._id, req.user.activeWorkspace, connectionId);
    if (!attempt) {
      return res.status(409).json({ error: 'A Google connection already exists or an operation is in progress.' });
    }

    return res.cookie(cookieName, attempt.browser, { ...cookieOptions, maxAge: STATE_TTL_MS })
      .json({ authorizationUrl: attempt.authorizationUrl });
  }

  async function callback(req, res) {
    const { state, code, error } = req.query;
    const { result, consumed } = await service.callback({ state, browser: req.cookies[cookieName], code, error });
    if (consumed) res.clearCookie(cookieName, cookieOptions);

    const location = new URL(config.frontendUrl);
    location.searchParams.set('google', result);
    return res.redirect(303, location.href);
  }

  async function status(req, res) {
    const result = await service.status(req.user._id, { workspace: req.user.activeWorkspace, connectionId: req.query.connectionId });
    if (!result) return res.status(409).json({ error: 'A Google connection operation is in progress.' });
    return res.status(result.status === 'refresh_unavailable' ? 502 : 200).json(result);
  }

  async function disconnect(req, res) {
    const result = await service.disconnect(req.user._id, { workspace: req.user.activeWorkspace, connectionId: req.query.connectionId });
    if (result === 'busy') return res.status(409).json({ error: 'A Google connection operation is in progress.' });
    if (result === 'revocation_failed') {
      return res.status(502).json({ error: 'Google could not revoke the connection. Try disconnecting again.' });
    }
    void recordAudit({ workspace: req.user.activeWorkspace, actor: req.user._id, action: 'google.connection_disassociated', resourceType: 'google_connection', resourceId: req.query.connectionId || 'active' }).catch(() => {});
    return res.clearCookie(cookieName, cookieOptions).status(204).end();
  }

  return { connect, callback, status, disconnect };
}
