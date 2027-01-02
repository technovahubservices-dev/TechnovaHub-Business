import fs from 'node:fs/promises';
import { createWorkspaceBrandingService } from '../services/workspaceBrandingService.js';

export function createWorkspaceBrandingController({ assetService } = {}) {
  const service = createWorkspaceBrandingService({ assetService });
  const workspaceId = (req) => req.tenant?.businessId;
  const requireManager = (req) => {
    if (!['business_owner', 'administrator'].includes(req.tenant?.role)) throw Object.assign(new Error('Administrator access is required to manage branding.'), { code: 'admin_required', status: 403 });
  };
  const fail = (res, error) => res.status(error?.status || (error?.code === 'admin_required' ? 403 : 503)).json({ error: error?.message || 'Branding settings are temporarily unavailable.', code: error?.code || 'branding_unavailable' });
  const update = async (req, res) => {
    try {
      requireManager(req);
      const connectionId = req.body?.connectionId || req.query?.connectionId;
      const removeLogo = req.body?.removeLogo === true || req.body?.removeLogo === 'true';
      let socialLinks = req.body?.socialLinks;
      if (typeof socialLinks === 'string' && socialLinks.trim()) {
        try { socialLinks = JSON.parse(socialLinks); } catch { throw Object.assign(new Error('Social links must be valid JSON.'), { code: 'branding_socialLinks_invalid', status: 400 }); }
      }
      const result = await service.save({ workspaceId: workspaceId(req), userId: req.user._id, connectionId, businessName: req.body?.businessName, address: req.body?.businessAddress, phoneNumber: req.body?.phoneNumber, emailAddress: req.body?.emailAddress, websiteUrl: req.body?.websiteUrl, tagline: req.body?.tagline, primaryBrandColor: req.body?.primaryBrandColor, secondaryBrandColor: req.body?.secondaryBrandColor, socialLinks, file: req.file, removeLogo });
      return res.json({ branding: result.settings });
    } catch (error) { return fail(res, error); }
    finally { if (req.file?.path) await fs.unlink(req.file.path).catch(() => {}); }
  };
  return {
    get: async (req, res) => { try { return res.json({ branding: await service.get(workspaceId(req)) }); } catch (error) { return fail(res, error); } },
    update,
    removeLogo: async (req, res) => { req.body = { ...(req.body || {}), removeLogo: true }; return update(req, res); },
  };
}
