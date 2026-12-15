import SeoAudit from '../models/SeoAudit.js';
import { crawlPublicSite } from '../services/seoCrawlerService.js';
import { analyzeCrawl } from '../services/seoAuditAnalysisService.js';

const sameWorkspace = (req) => req.workspace.workspace._id;
const locationAllowed = (req, locationId) => !locationId || req.workspace.role === 'business_owner' || (Array.isArray(req.workspace.locationIds) && req.workspace.locationIds.includes(String(locationId)));
const notFound = (res) => res.status(404).json({ error: 'SEO audit not found.', code: 'seo_audit_not_found' });

const comparison = (left = [], right = []) => {
  const key = (item) => `${item.code || ''}|${item.severity || ''}|${item.message || ''}|${item.url || ''}`;
  const before = new Map(left.map((item) => [key(item), item]));
  const after = new Map(right.map((item) => [key(item), item]));
  return {
    new: [...after.keys()].filter((keyValue) => !before.has(keyValue)).map((keyValue) => after.get(keyValue)),
    resolved: [...before.keys()].filter((keyValue) => !after.has(keyValue)).map((keyValue) => before.get(keyValue)),
    unchanged: [...after.keys()].filter((keyValue) => before.has(keyValue)).map((keyValue) => after.get(keyValue)),
  };
};

export function createSeoAuditControllerComplete(model = SeoAudit, crawler = crawlPublicSite) {
  const find = async (query) => model.findOne(query).lean();
  const safeFailure = (error) => String(error?.message || 'SEO audit failed').replace(/https?:\/\/[^\s]+/gi, '[endpoint]').slice(0, 300);
  return {
    list: async (req, res) => {
      const audits = await model.find({ workspace: sameWorkspace(req) }).sort('-createdAt').limit(50).lean();
      return res.json({ audits: audits.filter((audit) => locationAllowed(req, audit.locationId)) });
    },
    get: async (req, res) => {
      const audit = await find({ _id: req.params.id, workspace: sameWorkspace(req) });
      if (!audit || !locationAllowed(req, audit.locationId)) return notFound(res);
      return res.json({ audit });
    },
    compare: async (req, res) => {
      const [left, right] = await Promise.all([
        find({ _id: req.query.leftId, workspace: sameWorkspace(req) }),
        find({ _id: req.query.rightId, workspace: sameWorkspace(req) }),
      ]);
      if (!left || !right || !locationAllowed(req, left.locationId) || !locationAllowed(req, right.locationId) || left.url !== right.url) return res.status(400).json({ error: 'Select two audits for the same authorized website.', code: 'seo_audit_comparison_invalid' });
      return res.json({ left: { id: left._id, createdAt: left.createdAt }, right: { id: right._id, createdAt: right.createdAt }, comparison: comparison(left.findings, right.findings) });
    },
    run: async (req, res) => {
      try {
        const locationId = req.body?.locationId || null;
        if (!locationAllowed(req, locationId)) return res.status(403).json({ error: 'You do not have access to this Google location.', code: 'location_access_denied' });
        const crawl = await crawler(req.body?.url, { maxPages: req.body?.maxPages, maxDepth: req.body?.maxDepth });
        const analysis = analyzeCrawl(crawl);
        if (!crawl.pages?.length || analysis.crawlStatus === 'FAILED') return res.status(422).json({ error: 'The website did not return a public HTML page.', code: 'seo_fetch_failed' });
        const record = await model.create({
          workspace: sameWorkspace(req), locationId, url: crawl.startUrl, status: 'COMPLETED', score: analysis.score,
          pagesCrawled: crawl.pages.length, crawlStatus: analysis.crawlStatus, robotsChecked: crawl.robotsChecked ?? null, robotsStatus: crawl.robotsStatus ?? null,
          sitemapStatus: crawl.sitemapStatus ?? null, sitemapUrlsDiscovered: crawl.sitemapUrlsDiscovered ?? null,
          limits: crawl.limits ?? null, brokenLinks: crawl.brokenLinks, pageFindings: analysis.pages,
          findings: analysis.findings, recommendations: analysis.recommendations,
        });
        return res.status(201).json({ audit: record.toObject ? record.toObject() : record });
      } catch (error) {
        // Preserve an honest failed-audit record when the crawl itself fails;
        // never let persistence errors replace the original safe response.
        try {
          await model.create({ workspace: sameWorkspace(req), locationId, url: typeof req.body?.url === 'string' ? req.body.url.slice(0, 2048) : '', status: 'FAILED', crawlStatus: 'FAILED', error: safeFailure(error), checkedAt: new Date() });
        } catch { /* the request still returns the original sanitized failure */ }
        const status = error.status || 502;
        return res.status(status).json({ error: status === 400 ? error.message : safeFailure(error), code: status === 400 ? 'invalid_audit_url' : 'seo_fetch_failed' });
      }
    },
  };
}
