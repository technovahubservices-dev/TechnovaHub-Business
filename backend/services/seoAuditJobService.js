import SeoAudit from '../models/SeoAudit.js';
import { crawlPublicSite } from './seoCrawlerService.js';
import { analyzeCrawl } from './seoAuditAnalysisService.js';

export const safeSeoAuditFailure = (error) => String(error?.message || 'SEO audit failed').replace(/https?:\/\/[^\s]+/gi, '[endpoint]').slice(0, 300);

export function completedSeoAuditFields(crawl, analysis) {
  return {
    status: 'COMPLETED',
    score: analysis.score,
    scoreBreakdown: analysis.scoreBreakdown,
    pagesCrawled: crawl.pages.length,
    crawlStatus: analysis.crawlStatus,
    crawlVersion: 2,
    robotsChecked: crawl.robotsChecked ?? null,
    robotsStatus: crawl.robotsStatus ?? null,
    sitemapStatus: crawl.sitemapStatus ?? null,
    sitemapUrlsDiscovered: crawl.sitemapUrlsDiscovered ?? null,
    httpsStatus: crawl.httpsStatus ?? null,
    limits: crawl.limits ?? null,
    brokenLinks: crawl.brokenLinks,
    pageFindings: analysis.pages,
    findings: analysis.findings,
    recommendations: analysis.recommendations,
    checkedAt: new Date(),
    completedAt: new Date(),
    error: null,
  };
}

export async function executeSeoAudit({ auditId, workspace, attempt = 0, model = SeoAudit, crawler = crawlPublicSite }) {
  const audit = await model.findOneAndUpdate(
    { _id: auditId, workspace, status: 'QUEUED' },
    { $set: { status: 'RUNNING', startedAt: new Date(), error: null } },
    { new: true },
  ).lean();
  if (!audit) return { status: 'SKIPPED', reasonCode: 'audit_not_queued' };
  try {
    const crawl = await crawler(audit.url, { ...(audit.limits || {}) });
    const analysis = analyzeCrawl(crawl);
    if (!crawl.pages?.length || analysis.crawlStatus === 'FAILED') throw Object.assign(new Error('The website did not return a public HTML page.'), { status: 422 });
    const fields = completedSeoAuditFields(crawl, analysis);
    const updated = await model.findOneAndUpdate({ _id: auditId, workspace, status: 'RUNNING' }, { $set: fields }, { new: true }).lean();
    return { status: 'COMPLETED', audit: updated };
  } catch (error) {
    const retryable = Number(error?.status) === 408 || Number(error?.status) === 429 || Number(error?.status) >= 500 || ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED'].includes(error?.code);
    if (retryable && Number(attempt) < 1) {
      try { await model.findOneAndUpdate({ _id: auditId, workspace, status: 'RUNNING' }, { $set: { status: 'QUEUED', error: safeSeoAuditFailure(error) }, $unset: { startedAt: 1 } }); } catch { /* preserve the retryable crawl failure */ }
      throw error;
    }
    const updated = await model.findOneAndUpdate({ _id: auditId, workspace, status: 'RUNNING' }, { $set: { status: 'FAILED', crawlStatus: 'FAILED', error: safeSeoAuditFailure(error), checkedAt: new Date(), completedAt: new Date() } }, { new: true }).lean().catch(() => null);
    return { status: 'FAILED', reasonCode: error?.code || 'seo_fetch_failed', audit: updated };
  }
}
