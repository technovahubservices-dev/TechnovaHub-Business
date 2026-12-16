import SeoAudit from '../models/SeoAudit.js';
import { crawlPublicSite } from '../services/seoCrawlerService.js';
import { analyzeCrawl } from '../services/seoAuditAnalysisService.js';

const sameWorkspace = (req) => req.workspace.workspace._id;
const locationAllowed = (req, locationId) => !locationId || req.workspace.role === 'business_owner' || (Array.isArray(req.workspace.locationIds) && req.workspace.locationIds.includes(String(locationId)));
const notFound = (res) => res.status(404).json({ error: 'SEO audit not found.', code: 'seo_audit_not_found' });

function comparableUrl(value) {
  try {
    const url = new URL(String(value));
    url.username = '';
    url.password = '';
    url.hash = '';
    return url.toString();
  } catch {
    return String(value || '').trim();
  }
}

function findingKey(item = {}) {
  const code = String(item.code || '').trim().toLowerCase();
  const url = comparableUrl(item.url);
  if (code) return `code:${code}|url:${url}`;
  return `message:${String(item.message || '').trim().toLowerCase().replace(/\s+/g, ' ')}|url:${url}`;
}

const comparison = (left = [], right = []) => {
  const before = new Map(left.map((item) => [findingKey(item), item]));
  const after = new Map(right.map((item) => [findingKey(item), item]));
  return {
    new: [...after.keys()].filter((keyValue) => !before.has(keyValue)).map((keyValue) => after.get(keyValue)),
    resolved: [...before.keys()].filter((keyValue) => !after.has(keyValue)).map((keyValue) => before.get(keyValue)),
    unchanged: [...after.keys()].filter((keyValue) => before.has(keyValue)).map((keyValue) => after.get(keyValue)),
  };
};

function requestIdempotencyKey(req) {
  const value = req.get?.('Idempotency-Key') ?? req.headers?.['idempotency-key'];
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) return null;
  return typeof value === 'string' && /^[\x21-\x7e]{1,200}$/.test(value) ? value : '';
}

function safeStoredUrl(value) {
  try {
    const url = new URL(String(value));
    url.username = '';
    url.password = '';
    url.hash = '';
    return url.toString().slice(0, 2048);
  } catch {
    return '[invalid URL]';
  }
}

async function findByIdempotency(model, workspace, idempotencyKey) {
  if (!idempotencyKey || typeof model.findOne !== 'function') return null;
  return model.findOne({ workspace, idempotencyKey }).lean();
}

function sameAuditRequest(audit, url, locationId) {
  return comparableUrl(audit.url) === comparableUrl(url) && String(audit.locationId ?? '') === String(locationId ?? '');
}

function replayExisting(res, audit, url, locationId) {
  if (!sameAuditRequest(audit, url, locationId)) {
    return res.status(409).json({ error: 'The idempotency key was already used for another audit request.', code: 'idempotency_key_reused' });
  }
  if (audit.status === 'FAILED') {
    return res.status(422).json({ error: audit.error || 'The SEO audit could not be completed.', code: 'seo_fetch_failed', audit, deduplicated: true });
  }
  return res.status(200).json({ audit, deduplicated: true });
}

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
      if (!left || !right || !locationAllowed(req, left.locationId) || !locationAllowed(req, right.locationId) || comparableUrl(left.url) !== comparableUrl(right.url)) {
        return res.status(400).json({ error: 'Select two audits for the same authorized website.', code: 'seo_audit_comparison_invalid' });
      }
      return res.json({ left: { id: left._id, createdAt: left.createdAt }, right: { id: right._id, createdAt: right.createdAt }, comparison: comparison(left.findings, right.findings) });
    },
    run: async (req, res) => {
      const locationId = req.body?.locationId || null;
      const idempotencyKey = requestIdempotencyKey(req);
      if (idempotencyKey === '') return res.status(400).json({ error: 'The Idempotency-Key header is invalid.', code: 'invalid_idempotency_key' });
      if (!locationAllowed(req, locationId)) return res.status(403).json({ error: 'You do not have access to this Google location.', code: 'location_access_denied' });

      if (idempotencyKey) {
        const existing = await findByIdempotency(model, sameWorkspace(req), idempotencyKey);
        if (existing) return replayExisting(res, existing, req.body?.url, locationId);
      }

      let crawlCompleted = false;
      try {
        const crawl = await crawler(req.body?.url, { maxPages: req.body?.maxPages, maxDepth: req.body?.maxDepth });
        crawlCompleted = true;
        const analysis = analyzeCrawl(crawl);
        if (!crawl.pages?.length || analysis.crawlStatus === 'FAILED') {
          throw Object.assign(new Error('The website did not return a public HTML page.'), { status: 422, persistFailure: true });
        }
        const record = await model.create({
          workspace: sameWorkspace(req), locationId, url: crawl.startUrl, status: 'COMPLETED', score: analysis.score,
          pagesCrawled: crawl.pages.length, crawlStatus: analysis.crawlStatus, robotsChecked: crawl.robotsChecked ?? null, robotsStatus: crawl.robotsStatus ?? null,
          sitemapStatus: crawl.sitemapStatus ?? null, sitemapUrlsDiscovered: crawl.sitemapUrlsDiscovered ?? null,
          limits: crawl.limits ?? null, brokenLinks: crawl.brokenLinks, pageFindings: analysis.pages,
          findings: analysis.findings, recommendations: analysis.recommendations,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        });
        return res.status(201).json({ audit: record.toObject ? record.toObject() : record });
      } catch (error) {
        if (error?.code === 11000 && idempotencyKey) {
          const existing = await findByIdempotency(model, sameWorkspace(req), idempotencyKey);
          if (existing) return replayExisting(res, existing, req.body?.url, locationId);
        }
        if (!crawlCompleted || error?.persistFailure) {
          try {
            await model.create({
              workspace: sameWorkspace(req), locationId, url: safeStoredUrl(req.body?.url), status: 'FAILED', crawlStatus: 'FAILED', error: safeFailure(error), checkedAt: new Date(),
              ...(idempotencyKey ? { idempotencyKey } : {}),
            });
          } catch { /* preserve the original safe response if failure history cannot be saved */ }
        }
        const status = error.status || 502;
        return res.status(status).json({ error: status === 400 ? error.message : safeFailure(error), code: status === 400 ? 'invalid_audit_url' : 'seo_fetch_failed' });
      }
    },
  };
}
