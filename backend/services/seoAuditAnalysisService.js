const findingWeight = { ERROR: 25, WARNING: 12, INFO: 4 };

export function inspectSeoPage(html, url) {
  const source = String(html || '');
  const title = source.match(/<title[^>]*>([^<]*)/i)?.[1]?.trim() || '';
  const description = source.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)/i)?.[1] || '';
  const headings = (source.match(/<h[1-6]\b/gi) || []).length;
  const canonical = /<link[^>]+rel=["'][^"']*canonical[^"']*["']/i.test(source);
  const structured = /application\/ld\+json/i.test(source);
  const findings = [];
  if (!title) findings.push({ code: 'missing_title', severity: 'ERROR', message: 'Page title is missing.', url });
  if (!description) findings.push({ code: 'missing_description', severity: 'WARNING', message: 'Meta description is missing.', url });
  if (!headings) findings.push({ code: 'missing_headings', severity: 'WARNING', message: 'No heading elements were found in the fetched HTML. Client-rendered headings are not evaluated by this crawler.', url });
  if (!canonical) findings.push({ code: 'missing_canonical', severity: 'INFO', message: 'Canonical URL was not found.', url });
  if (!structured) findings.push({ code: 'missing_structured_data', severity: 'INFO', message: 'No JSON-LD structured data was found.', url });
  const score = Math.max(0, 100 - findings.reduce((total, finding) => total + (findingWeight[finding.severity] || 0), 0));
  return { title, description, headings, canonical, structured, score, findings, recommendations: findings.map((finding) => `Address ${finding.code.replaceAll('_', ' ')}.`), url };
}

export function analyzeCrawl(crawl) {
  const pages = (crawl?.pages || []).map((page) => ({
    url: page.url.toString(),
    status: page.status,
    depth: page.depth,
    contentType: page.contentType,
    ...(page.contentType?.includes('text/html') && page.status >= 200 && page.status < 400
      ? inspectSeoPage(page.text, page.url.toString())
      : { findings: [], recommendations: [], score: null, headings: null }),
  }));
  const htmlPages = pages.filter((page) => page.score !== null);
  const findings = htmlPages.flatMap((page) => page.findings);
  if ((crawl?.brokenLinks || []).length) findings.push({ code: 'broken_links', severity: 'ERROR', message: `${crawl.brokenLinks.length} internal link(s) returned an error.` });
  const recommendations = findings.map((finding) => `Address ${finding.code.replaceAll('_', ' ')}.`);
  const score = htmlPages.length ? Math.round(htmlPages.reduce((sum, page) => sum + page.score, 0) / htmlPages.length) : null;
  const failedPages = pages.filter((page) => page.status < 200 || page.status >= 400 || !page.contentType?.includes('text/html')).length;
  return { pages, findings, recommendations, score, crawlStatus: failedPages ? (htmlPages.length ? 'PARTIAL' : 'FAILED') : 'COMPLETED' };
}
