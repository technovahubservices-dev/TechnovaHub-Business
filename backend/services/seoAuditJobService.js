import SeoAudit from '../models/SeoAudit.js';
import { crawlPublicSite } from './seoCrawlerService.js';
import { analyzeCrawl } from './seoAuditAnalysisService.js';
import { renderSeoPage } from './seoBrowserRenderer.js';
import { measurePageSpeed } from './seoPerformanceService.js';

export const safeSeoAuditFailure = (error) => String(error?.message || 'SEO audit failed').replace(/https?:\/\/[^\s]+/gi, '[endpoint]').slice(0, 300);

export function completedSeoAuditFields(crawl, analysis) {
  const htmlPages = (crawl.pages || []).filter((page) => page.contentType?.includes('text/html') && page.status >= 200 && page.status < 400);
  const renderedPages = htmlPages.filter((page) => page.renderStatus === 'RENDERED').length;
  const failedRenderedPages = htmlPages.filter((page) => ['UNAVAILABLE', 'NOT_ENABLED', 'FAILED', 'TIME_LIMIT'].includes(page.renderStatus)).length;
  const renderStatus = htmlPages.length && renderedPages === htmlPages.length
    ? 'RENDERED'
    : renderedPages
      ? 'PARTIAL'
      : failedRenderedPages
        ? 'UNAVAILABLE'
        : 'INITIAL_HTML';
  return {
    status: 'COMPLETED',
    score: analysis.score,
    scoreBreakdown: analysis.scoreBreakdown,
    scoreVersion: analysis.scoreVersion || analysis.scoreBreakdown?.scoringVersion || '3.0.0',
    coverage: analysis.coverage || analysis.scoreBreakdown?.coverage || null,
    pagesCrawled: crawl.pages.length,
    crawlStatus: analysis.crawlStatus,
    crawlVersion: 3,
    robotsChecked: crawl.robotsChecked ?? null,
    robotsStatus: crawl.robotsStatus ?? null,
    sitemapStatus: crawl.sitemapStatus ?? null,
    sitemapUrlsDiscovered: crawl.sitemapUrlsDiscovered ?? null,
    httpsStatus: crawl.httpsStatus ?? null,
    limits: crawl.limits ?? null,
    brokenLinks: crawl.brokenLinks,
    externalLinks: crawl.externalLinks,
    brokenExternalLinks: crawl.brokenExternalLinks,
    renderStatus,
    performanceMeasurements: analysis.performanceMeasurements || null,
    pageFindings: analysis.pages,
    findings: analysis.findings,
    recommendations: analysis.recommendations,
    checkedAt: new Date(),
    completedAt: new Date(),
    error: null,
  };
}

export async function executeSeoAudit({ auditId, workspace, attempt = 0, model = SeoAudit, crawler = crawlPublicSite, renderer = renderSeoPage, performanceMeasurer = measurePageSpeed }) {
  const audit = await model.findOneAndUpdate(
    { _id: auditId, workspace, status: 'QUEUED', cancelRequested: { $ne: true } },
    { $set: { status: 'RUNNING', startedAt: new Date(), error: null, progress: { pagesCrawled: 0, pagesDiscovered: 1, currentUrl: null, renderStatus: 'STARTING' } } },
    { new: true },
  ).lean();
  if (!audit) return { status: 'SKIPPED', reasonCode: 'audit_not_queued' };
  try {
    const progress = async (value) => {
      if (typeof model.findOneAndUpdate !== 'function') return;
      if (typeof model.findOne === 'function') {
        const query = model.findOne({ _id: auditId, workspace });
        const selected = typeof query?.select === 'function' ? query.select('cancelRequested') : query;
        const current = await (typeof selected?.lean === 'function' ? selected.lean() : selected).catch?.(() => null);
        if (current?.cancelRequested) throw Object.assign(new Error('The SEO audit was cancelled.'), { code: 'seo_audit_cancelled', status: 499 });
      }
      const update = model.findOneAndUpdate({ _id: auditId, workspace, status: 'RUNNING' }, { $set: { progress: { ...value, updatedAt: new Date() } } }, { new: false });
      if (typeof update?.catch === 'function') await update.catch(() => {}); else await update;
    };
    const crawl = await crawler(audit.url, { ...(audit.limits || {}), renderer, onProgress: progress });
    const analysis = analyzeCrawl(crawl);
    if (!crawl.pages?.length || analysis.crawlStatus === 'FAILED') throw Object.assign(new Error('The website did not return a public HTML page.'), { status: 422 });
    analysis.performanceMeasurements = await performanceMeasurer({ url: crawl.startUrl, strategy: 'mobile' }).catch((error) => ({ status: 'UNAVAILABLE', provider: 'Google PageSpeed Insights', reason: String(error?.message || 'PageSpeed request failed').slice(0, 240), measuredAt: new Date().toISOString() }));
    const fields = completedSeoAuditFields(crawl, analysis);
    const updated = await model.findOneAndUpdate({ _id: auditId, workspace, status: 'RUNNING' }, { $set: fields }, { new: true }).lean();
    return { status: 'COMPLETED', audit: updated };
  } catch (error) {
    const retryable = Number(error?.status) === 408 || Number(error?.status) === 429 || Number(error?.status) >= 500 || ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED'].includes(error?.code);
    if (retryable && Number(attempt) < 1) {
      try { await model.findOneAndUpdate({ _id: auditId, workspace, status: 'RUNNING' }, { $set: { status: 'QUEUED', error: safeSeoAuditFailure(error) }, $unset: { startedAt: 1 } }); } catch { /* preserve the retryable crawl failure */ }
      throw error;
    }
    const cancelled = error?.code === 'seo_audit_cancelled';
    const updated = await model.findOneAndUpdate({ _id: auditId, workspace, status: 'RUNNING' }, { $set: { status: cancelled ? 'CANCELLED' : 'FAILED', crawlStatus: cancelled ? 'CANCELLED' : 'FAILED', error: cancelled ? 'The SEO audit was cancelled.' : safeSeoAuditFailure(error), checkedAt: new Date(), completedAt: new Date() } }, { new: true }).lean().catch(() => null);
    return { status: cancelled ? 'CANCELLED' : 'FAILED', reasonCode: error?.code || 'seo_fetch_failed', audit: updated };
  }
}
