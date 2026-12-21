import SeoAudit from '../models/SeoAudit.js';
import PDFDocument from 'pdfkit';
import { crawlPublicSite, safePublicUrl } from '../services/seoCrawlerService.js';
import { analyzeCrawl } from '../services/seoAuditAnalysisService.js';
import { enqueueSeoAudit, getJobQueue } from '../services/jobQueue.js';
import { completedSeoAuditFields, runSeoAuditWithDeadline, safeSeoAuditFailure, seoAuditExecutionTimeoutMs } from '../services/seoAuditJobService.js';
import { renderSeoPage } from '../services/seoBrowserRenderer.js';

const sameWorkspace = (req) => req.workspace.workspace._id;
const locationAllowed = (req, locationId) => !locationId || req.workspace.role === 'business_owner' || (Array.isArray(req.workspace.locationIds) && req.workspace.locationIds.includes(String(locationId)));
const notFound = (res) => res.status(404).json({ error: 'SEO audit not found.', code: 'seo_audit_not_found' });
const findingStatuses = new Set(['OPEN', 'IN_PROGRESS', 'FIXED', 'IGNORED']);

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

function normalizeFinding(item = {}) {
  return {
    ...item,
    status: findingStatuses.has(item.status) ? item.status : 'OPEN',
    category: item.category || 'TECHNICAL',
    title: item.title || item.message || item.code || 'SEO finding',
    evidence: item.evidence || '',
    whyItMatters: item.whyItMatters || 'Addressing this issue can improve crawlability, accessibility, or search presentation.',
    recommendation: item.recommendation || (item.code ? `Address ${String(item.code).replaceAll('_', ' ')}.` : 'Review this finding.'),
    implementationGuidance: item.implementationGuidance || 'Review the affected page and verify the change with a new audit.',
  };
}

function normalizeAudit(audit) {
  if (!audit) return audit;
  return { ...audit, findings: (audit.findings || []).map(normalizeFinding) };
}

function findingKey(item = {}) {
  const code = String(item.code || '').trim().toLowerCase();
  const url = comparableUrl(item.url);
  return code ? `code:${code}|url:${url}` : `message:${String(item.message || '').trim().toLowerCase().replace(/\s+/g, ' ')}|url:${url}`;
}

const comparison = (left = [], right = []) => {
  const before = new Map(left.map((item) => [findingKey(item), item]));
  const after = new Map(right.map((item) => [findingKey(item), item]));
  return {
    new: [...after.keys()].filter((key) => !before.has(key)).map((key) => normalizeFinding(after.get(key))),
    resolved: [...before.keys()].filter((key) => !after.has(key)).map((key) => normalizeFinding(before.get(key))),
    unchanged: [...after.keys()].filter((key) => before.has(key)).map((key) => normalizeFinding(after.get(key))),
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
  if (!sameAuditRequest(audit, url, locationId)) return res.status(409).json({ error: 'The Idempotency-Key was already used for another audit request.', code: 'idempotency_key_reused' });
  const normalized = normalizeAudit(audit);
  if (audit.status === 'FAILED') return res.status(422).json({ error: audit.error || 'The SEO audit could not be completed.', code: audit.errorCode || 'seo_fetch_failed', audit: normalized, deduplicated: true });
  if (['QUEUED', 'RUNNING'].includes(audit.status)) return res.status(202).json({ audit: normalized, deduplicated: true });
  return res.status(200).json({ audit: normalized, deduplicated: true });
}

export function createSeoAuditControllerComplete(model = SeoAudit, crawler = crawlPublicSite, dependencies = {}) {
  const find = async (query) => model.findOne(query).lean();
  const safeFailure = safeSeoAuditFailure;
  const queueLoader = dependencies.queueLoader ?? getJobQueue;
  const enqueue = dependencies.enqueue ?? enqueueSeoAudit;
  const validateUrl = dependencies.validateUrl ?? safePublicUrl;
  return {
    list: async (req, res) => {
      const requestedLimit = Number(req.query?.limit);
      const requestedOffset = Number(req.query?.offset);
      const limit = Number.isInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 100) : 50;
      const offset = Number.isInteger(requestedOffset) ? Math.max(requestedOffset, 0) : 0;
      const query = model.find({ workspace: sameWorkspace(req) }).sort('-createdAt');
      const audits = await (typeof query.skip === 'function' ? query.skip(offset).limit(limit).lean() : query.limit(limit).lean());
      return res.json({ audits: audits.filter((audit) => locationAllowed(req, audit.locationId)).map(normalizeAudit), pagination: { limit, offset, returned: audits.length, hasMore: audits.length === limit } });
    },
    get: async (req, res) => {
      const audit = await find({ _id: req.params.id, workspace: sameWorkspace(req) });
      if (!audit || !locationAllowed(req, audit.locationId)) return notFound(res);
      return res.json({ audit: normalizeAudit(audit) });
    },
    compare: async (req, res) => {
      const [left, right] = await Promise.all([find({ _id: req.query.leftId, workspace: sameWorkspace(req) }), find({ _id: req.query.rightId, workspace: sameWorkspace(req) })]);
      if (!left || !right || !locationAllowed(req, left.locationId) || !locationAllowed(req, right.locationId) || comparableUrl(left.url) !== comparableUrl(right.url)) return res.status(400).json({ error: 'Select two audits for the same authorized website.', code: 'seo_audit_comparison_invalid' });
      return res.json({ left: { id: left._id, createdAt: left.createdAt }, right: { id: right._id, createdAt: right.createdAt }, comparison: comparison(left.findings, right.findings) });
    },
    export: async (req, res) => {
      const audit = await find({ _id: req.params.id, workspace: sameWorkspace(req) });
      if (!audit || !locationAllowed(req, audit.locationId)) return notFound(res);
      if (String(req.query?.format || 'pdf').toLowerCase() !== 'pdf') return res.status(400).json({ error: 'Only PDF SEO audit exports are supported.', code: 'invalid_seo_export_format' });
      const report = normalizeAudit(audit);
      const document = new PDFDocument({ margin: 48, compress: false });
      const chunks = [];
      document.on('data', (chunk) => chunks.push(chunk));
      const completed = new Promise((resolve, reject) => { document.on('end', () => resolve(Buffer.concat(chunks))); document.on('error', reject); });
      document.fontSize(20).text('GMBOT SEO Audit');
      document.moveDown(0.4).fontSize(10).text(`Website: ${report.url}`);
      document.text(`Audited: ${report.createdAt ? new Date(report.createdAt).toISOString() : 'Not available'}`);
      document.text(`Overall health: ${report.score ?? 'Not measured'}/100`);
      document.text(`Pages crawled: ${report.pagesCrawled ?? 'Not available'} | Crawl status: ${report.crawlStatus || 'Not available'}`);
      document.moveDown().fontSize(13).text('Score breakdown');
      const breakdown = report.scoreBreakdown || {};
       for (const [label, value] of [['Technical SEO', breakdown.technical], ['On-page SEO', breakdown.onPage], ['Indexability', breakdown.indexability], ['Content quality', breakdown.contentQuality], ['Structured data', breakdown.structuredData], ['Performance', breakdown.performance], ['Local SEO', breakdown.local]]) document.fontSize(10).text(`${label}: ${value ?? 'Not measured'}/100`);
       if (report.scoreVersion) document.fontSize(9).text(`Scoring version: ${report.scoreVersion}`);
       if (report.coverage) document.fontSize(9).text(`Coverage: ${report.coverage.percentage ?? 'Not available'}% (${report.coverage.measuredChecks ?? 0} measured checks; ${report.coverage.unavailableChecks ?? 0} unavailable)`);
      document.moveDown().fontSize(13).text('Findings');
      if (!report.findings?.length) document.fontSize(10).text('No saved findings.');
      for (const finding of report.findings || []) {
        document.moveDown(0.35).fontSize(10).text(`[${finding.severity || 'INFO'}] ${finding.title || finding.code} (${finding.category || 'TECHNICAL'}) — ${finding.status || 'OPEN'}`);
        document.fontSize(9).text(finding.message || '');
        if (finding.url) document.text(`URL: ${finding.url}`);
        if (finding.evidence) document.text(`Evidence: ${finding.evidence}`);
        if (finding.recommendation) document.text(`Recommended fix: ${finding.recommendation}`);
      }
       document.moveDown().fontSize(9).text(`Provider boundary: ${report.performanceMeasurements?.status === 'AVAILABLE' ? 'PageSpeed metrics were measured and timestamped by Google PageSpeed Insights.' : 'PageSpeed/Core Web Vitals, Search Console rankings, backlink data, competitor visibility and verified local ranking positions were not measured unless explicitly returned by a configured provider.'}`);
      document.end();
      const buffer = await completed;
      res.type('application/pdf').set('Content-Disposition', `attachment; filename="seo-audit-${String(report._id)}.pdf"`);
      return res.send(buffer);
    },
    updateFindingStatus: async (req, res) => {
      const status = String(req.body?.status || '').toUpperCase();
      if (!findingStatuses.has(status)) return res.status(400).json({ error: 'Choose OPEN, IN_PROGRESS, FIXED or IGNORED.', code: 'invalid_finding_status' });
      const audit = await find({ _id: req.params.id, workspace: sameWorkspace(req) });
      if (!audit || !locationAllowed(req, audit.locationId)) return notFound(res);
      const requestedId = String(req.body?.findingId || '');
      const requestedCode = String(req.body?.code || '');
      const requestedUrl = String(req.body?.url || '');
      const index = (audit.findings || []).findIndex((item) => (requestedId && String(item._id) === requestedId) || (!requestedId && item.code === requestedCode && comparableUrl(item.url) === comparableUrl(requestedUrl)));
      if (index < 0) return res.status(404).json({ error: 'SEO finding not found.', code: 'seo_finding_not_found' });
      const prefix = `findings.${index}`;
      const update = { $set: { [`${prefix}.status`]: status, [`${prefix}.resolvedAt`]: ['FIXED', 'IGNORED'].includes(status) ? new Date() : null, [`${prefix}.resolvedBy`]: ['FIXED', 'IGNORED'].includes(status) ? req.user._id : null } };
      const updated = await model.findOneAndUpdate({ _id: req.params.id, workspace: sameWorkspace(req) }, update, { new: true, runValidators: true }).lean();
      return updated ? res.json({ audit: normalizeAudit(updated) }) : notFound(res);
    },
    cancel: async (req, res) => {
      const audit = await find({ _id: req.params.id, workspace: sameWorkspace(req) });
      if (!audit || !locationAllowed(req, audit.locationId)) return notFound(res);
      if (!['QUEUED', 'RUNNING'].includes(audit.status)) return res.status(409).json({ error: 'Only queued or running audits can be cancelled.', code: 'seo_audit_not_cancellable' });
      const updated = await model.findOneAndUpdate({ _id: req.params.id, workspace: sameWorkspace(req), status: { $in: ['QUEUED', 'RUNNING'] } }, { $set: { cancelRequested: true, ...(audit.status === 'QUEUED' ? { status: 'CANCELLED', crawlStatus: 'CANCELLED', completedAt: new Date(), error: 'The SEO audit was cancelled.' } : {}) } }, { new: true }).lean();
      return updated ? res.json({ audit: normalizeAudit(updated) }) : notFound(res);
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
      let queue = null;
      try { queue = dependencies.queue ?? await queueLoader(); }
      catch (error) {
        console.warn('SEO audit queue unavailable; using synchronous crawl path', { workspace: String(sameWorkspace(req)), errorName: error?.name, errorCode: error?.code, errorMessage: safeFailure(error) });
        queue = null;
      }
      if (queue) {
        let queued;
        try {
          const safeUrl = await validateUrl(req.body?.url);
          queued = await model.create({ workspace: sameWorkspace(req), locationId, url: safeUrl.toString(), status: 'QUEUED', crawlStatus: 'QUEUED', crawlVersion: 3, limits: { maxPages: req.body?.maxPages, maxDepth: req.body?.maxDepth, maxDurationMs: req.body?.maxDurationMs, maxExternalLinks: req.body?.maxExternalLinks }, checkedAt: new Date(), ...(idempotencyKey ? { idempotencyKey } : {}) });
          const job = await enqueue({ auditId: queued._id, workspace: sameWorkspace(req) }, { queue });
          if (!job) throw Object.assign(new Error('The SEO audit queue is unavailable.'), { code: 'seo_audit_queue_unavailable', status: 503 });
           console.info('SEO audit enqueued', { auditId: String(queued._id), jobId: String(job.id), workspace: String(sameWorkspace(req)), queue: queue.name || queue.opts?.name || 'configured' });
          const audit = await model.findOneAndUpdate({ _id: queued._id, workspace: sameWorkspace(req), status: 'QUEUED' }, { $set: { jobId: String(job.id) } }, { new: true }).lean();
          return res.status(202).json({ audit: normalizeAudit(audit || queued.toObject?.() || queued), queued: true });
        } catch (error) {
          if (error?.code === 11000 && idempotencyKey) {
            const existing = await findByIdempotency(model, sameWorkspace(req), idempotencyKey);
            if (existing) return replayExisting(res, existing, req.body?.url, locationId);
          }
          if (typeof model.updateOne === 'function' && queued?._id) await model.updateOne({ _id: queued._id, workspace: sameWorkspace(req), status: 'QUEUED' }, { $set: { status: 'FAILED', crawlStatus: 'FAILED', error: safeFailure(error), completedAt: new Date() } }).catch(() => {});
           console.error('SEO audit enqueue failed', { workspace: String(sameWorkspace(req)), errorName: error?.name, errorCode: error?.code, errorMessage: safeFailure(error) });
           return res.status(error.status || 503).json({ error: error.status === 400 ? error.message : 'The SEO audit could not be queued.', code: error.status === 400 ? 'invalid_audit_url' : (error.code || 'seo_audit_queue_unavailable') });
        }
      }
      let crawlCompleted = false;
      try {
        const crawl = await runSeoAuditWithDeadline(({ signal, deadline }) => crawler(req.body?.url, { maxPages: req.body?.maxPages, maxDepth: req.body?.maxDepth, maxDurationMs: req.body?.maxDurationMs, renderer: dependencies.renderer ?? renderSeoPage, signal, deadline }), { executionTimeoutMs: seoAuditExecutionTimeoutMs() });
        crawlCompleted = true;
        const analysis = analyzeCrawl(crawl);
        if (!crawl.pages?.length || analysis.crawlStatus === 'FAILED') throw Object.assign(new Error('The website did not return a public HTML page.'), { status: 422, persistFailure: true });
        const record = await model.create({ workspace: sameWorkspace(req), locationId, url: crawl.startUrl, ...completedSeoAuditFields(crawl, analysis), ...(idempotencyKey ? { idempotencyKey } : {}) });
        return res.status(201).json({ audit: normalizeAudit(record.toObject ? record.toObject() : record) });
      } catch (error) {
        if (error?.code === 11000 && idempotencyKey) {
          const existing = await findByIdempotency(model, sameWorkspace(req), idempotencyKey);
          if (existing) return replayExisting(res, existing, req.body?.url, locationId);
        }
        if (!crawlCompleted || error?.persistFailure) {
          try { await model.create({ workspace: sameWorkspace(req), locationId, url: safeStoredUrl(req.body?.url), status: 'FAILED', crawlStatus: 'FAILED', error: safeFailure(error), errorCode: error?.code || 'seo_fetch_failed', checkedAt: new Date(), completedAt: new Date(), ...(idempotencyKey ? { idempotencyKey } : {}) }); } catch { /* preserve the original safe response if failure history cannot be saved */ }
        }
        const status = error.status || 502;
        return res.status(status).json({ error: status === 400 ? error.message : safeFailure(error), code: status === 400 ? 'invalid_audit_url' : (error?.code || 'seo_fetch_failed') });
      }
    },
  };
}
