const findingWeight = { ERROR: 25, WARNING: 12, INFO: 4 };
const nonScoringFindings = new Set(['headings_not_evaluated']);

function findingPenalty(finding) {
  return nonScoringFindings.has(finding.code) ? 0 : (findingWeight[finding.severity] || 0);
}

export function inspectSeoPage(html, url) {
  const source = String(html || '');
  const title = source.match(/<title[^>]*>([^<]*)/i)?.[1]?.trim() || '';
  const description = source.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)/i)?.[1] || '';
  const headings = (source.match(/<h[1-6]\b/gi) || []).length;
  const h1Count = (source.match(/<h1\b/gi) || []).length;
  const images = [...source.matchAll(/<img\b([^>]*)>/gi)].map((match) => match[1] || '');
  const missingAlt = images.filter((attributes) => !/\balt\s*=/i.test(attributes) && !/aria-hidden\s*=\s*["']true["']/i.test(attributes)).length;
  const viewport = /<meta[^>]+name=["']viewport["']/i.test(source);
  const robotsMeta = source.match(/<meta[^>]+name=["']robots["'][^>]+content=["']([^"']*)/i)?.[1] || '';
  const language = /<html\b[^>]*\blang=["'][^"']+["']/i.test(source);
  const jsLikely = /<div\b[^>]*(?:id|class)=["'][^"']*(?:app|root|__next|gatsby)[^"']*["'][^>]*>\s*<\/div>/i.test(source) || /<script\b[^>]+src=/i.test(source) && headings === 0;
  const canonical = /<link[^>]+rel=["'][^"']*canonical[^"']*["']/i.test(source);
  const structured = /application\/ld\+json/i.test(source);
  const findings = [];
  if (!title) findings.push({ code: 'missing_title', severity: 'ERROR', message: 'Page title is missing.', url });
  if (!description) findings.push({ code: 'missing_description', severity: 'WARNING', message: 'Meta description is missing.', url });
  if (!headings) {
    if (jsLikely) {
      findings.push({ code: 'headings_not_evaluated', severity: 'WARNING', message: 'JavaScript-rendered headings could not be evaluated from the initial HTML.', url });
    } else {
      findings.push({ code: 'missing_headings', severity: 'WARNING', message: 'No heading elements were found in the fetched HTML.', url });
    }
  }
  if (missingAlt) findings.push({ code: 'missing_image_alt', severity: 'WARNING', message: `${missingAlt} image(s) are missing alternative text.`, url });
  if (!canonical) findings.push({ code: 'missing_canonical', severity: 'INFO', message: 'Canonical URL was not found.', url });
  if (!structured) findings.push({ code: 'missing_structured_data', severity: 'INFO', message: 'No JSON-LD structured data was found.', url });
  const score = Math.max(0, 100 - findings.reduce((total, finding) => total + findingPenalty(finding), 0));
  return { title, description, titleLength: title.length, descriptionLength: description.length, headings, h1Count, images: images.length, missingAlt, canonical, robotsMeta, viewport, language, jsLikely, structured, score, findings, recommendations: findings.filter((finding) => !nonScoringFindings.has(finding.code)).map((finding) => `Address ${finding.code.replaceAll('_', ' ')}.`), url };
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
  const globalFindings = [];
  if ((crawl?.brokenLinks || []).length) globalFindings.push({ code: 'broken_links', severity: 'ERROR', message: `${crawl.brokenLinks.length} internal link(s) returned an error.` });
  findings.push(...globalFindings);
  const uniqueFindings = [...new Map(findings.map((finding) => [`${finding.code}|${finding.severity}|${finding.url || ''}`, finding])).values()];
  const recommendations = [...new Set(uniqueFindings.filter((finding) => !nonScoringFindings.has(finding.code)).map((finding) => `Address ${finding.code.replaceAll('_', ' ')}.`))];
  const pageScore = htmlPages.length ? htmlPages.reduce((sum, page) => sum + page.score, 0) / htmlPages.length : null;
  const globalPenalty = globalFindings.reduce((total, finding) => total + findingPenalty(finding), 0);
  const score = pageScore === null ? null : Math.max(0, Math.min(100, Math.round(pageScore - globalPenalty)));
  const failedPages = pages.filter((page) => page.status < 200 || page.status >= 400 || !page.contentType?.includes('text/html')).length;
  return { pages, findings: uniqueFindings, recommendations, score, crawlStatus: failedPages ? (htmlPages.length ? 'PARTIAL' : 'FAILED') : 'COMPLETED' };
}
