import Business from '../models/Business.js';
import InstagramConnection from '../models/InstagramConnection.js';
import { createInstagramTokenDiagnosticService } from '../services/instagramTokenDiagnosticService.js';

const workspaceId = (req) => req.tenant?.businessId || req.workspace?.workspace?._id || req.user?.activeWorkspace;
const adminRole = (role) => ['business_owner', 'administrator'].includes(String(role));

export function createInstagramTokenDiagnosticController({ config, service, businessModel = Business, connectionModel = InstagramConnection } = {}) {
  const diagnostic = service || createInstagramTokenDiagnosticService({ config, connectionModel });
  return async (req, res) => {
    try {
      const workspace = workspaceId(req);
      if (!adminRole(req.tenant?.role || req.workspace?.role)) return res.status(403).json({ error: 'Owner or administrator access is required.', code: 'admin_required' });
      const business = await businessModel.findById(workspace).select('owner').lean();
      if (!business) return res.status(404).json({ error: 'Business not found.', code: 'business_not_found' });
      const connectionId = String(req.query?.connectionId || '');
      if (!connectionId) return res.status(400).json({ error: 'A connectionId is required.', code: 'instagram_connection_required' });
      const selectedInstagramAccountId = String(req.query?.instagramAccountId || '');
      if (!selectedInstagramAccountId) return res.status(400).json({ error: 'An instagramAccountId is required.', code: 'instagram_account_id_required' });
      const result = await diagnostic.debugToken({ workspace, connectionId, selectedInstagramAccountId });
      return res.json(result);
    } catch (error) {
      return res.status(Number(error?.status) || 502).json({ error: error?.message || 'Unable to diagnose the Instagram token.', code: error?.code || 'instagram_token_diagnostic_failed' });
    }
  };
}
