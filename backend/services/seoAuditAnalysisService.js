import { createHash } from 'node:crypto';
import { renderedDocumentEvidence, validateRenderedHtml, visibleTextFromHtml } from './seoRenderedDocumentService.js';

const findingWeight = { ERROR: 25, WARNING: 12, INFO: 4 };
const nonScoringFindings = new Set(['headings_not_evaluated', 'structured_data_semantic_issue', 'canonical_mismatch', 'rendered_dom_unavailable']);

function findingPenalty(finding = {}) {
  return nonScoringFindings.has(finding.code) ? 0 : (findingWeight[finding.severity] || 0);
}

function textContent(value) {
  return String(value || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

function normalizedText(value) {
  return textContent(value).toLocaleLowerCase().replace(/\s+/g, ' ').trim();
}

function fingerprint(value) {
  return createHash('sha256').update(normalizedText(value)).digest('hex');
}

function attribute(tag, name) {
  const match = String(tag || '').match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, 'i'));
  return match?.[1]?.trim() || '';
}

export function normalizedSeoUrl(value, base) {
  try {
    const url = new URL(String(value), base);
    url.hash = '';
    url.hostname = url.hostname.toLowerCase();
    if ((url.protocol === 'https:' && url.port === '443') || (url.protocol === 'http:' && url.port === '80')) url.port = '';
    const tracking = [...url.searchParams.keys()].filter((key) => /^(utm_[^=]+|fbclid|gclid|dclid|msclkid)$/i.test(key));
    for (const key of tracking) url.searchParams.delete(key);
    const params = [...url.searchParams.entries()].sort(([a, av], [b, bv]) => a.localeCompare(b) || av.localeCompare(bv));
    url.search = new URLSearchParams(params).toString();
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, '');
    return url.toString();
  } catch {
    return String(value || '').trim().replace(/\/$/, '');
  }
}

function makeFinding({ code, severity, category, title, message, url, evidence, whyItMatters, recommendation, implementationGuidance }) {
  return {
    code,
    severity,
    category,
    status: 'OPEN',
    title: title || message,
    message,
    evidence: evidence || '',
    whyItMatters: whyItMatters || 'Addressing this issue can improve crawlability, accessibility, or search presentation.',
    recommendation: recommendation || `Address ${String(code || '').replaceAll('_', ' ')}.`,
    implementationGuidance: implementationGuidance || 'Review the affected page and verify the change with a new audit.',
    ...(url ? { url } : {}),
    detectedAt: new Date().toISOString(),
  };
}

function inspectStructuredData(source, url) {
  const scripts = [...source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter((match) => /application\/ld\+json/i.test(attribute(match[1], 'type')))
    .map((match) => match[2].trim())
    .filter(Boolean);
  const types = [];
  const invalid = [];
  const semantic = [];
  const ids = new Map();
  const required = { Article: ['headline'], Product: ['name'], BreadcrumbList: ['itemListElement'], LocalBusiness: ['name'], Organization: ['name'], WebSite: ['name'], WebPage: ['name'], Service: ['name'] };
  for (const script of scripts) {
    try {
      const parsed = JSON.parse(script);
      const nodes = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.['@graph']) ? parsed['@graph'] : [parsed]);
      for (const node of nodes) {
        if (node?.['@type']) types.push(...(Array.isArray(node['@type']) ? node['@type'] : [node['@type']]));
        if (!node || typeof node !== 'object' || !node['@context'] || !node['@type']) invalid.push('JSON-LD is missing @context or @type.');
        if (node?.['@context'] && !String(node['@context']).includes('schema.org')) semantic.push('JSON-LD @context is not schema.org.');
        if (node?.['@id']) {
          const id = String(node['@id']);
          const type = JSON.stringify(node['@type']);
          if (ids.has(id)) semantic.push(`JSON-LD entity @id is duplicated (${id}).`);
          ids.set(id, type);
        }
        const nodeTypes = Array.isArray(node?.['@type']) ? node['@type'] : [node?.['@type']];
        for (const type of nodeTypes) for (const property of required[type] || []) if (node[property] === undefined || node[property] === null || node[property] === '') semantic.push(`${type} is missing the ${property} property.`);
      }
    } catch {
      invalid.push('JSON-LD could not be parsed as valid JSON.');
    }
  }
  const findings = [];
  if (!scripts.length) findings.push(makeFinding({ code: 'missing_structured_data', severity: 'INFO', category: 'STRUCTURED_DATA', title: 'No JSON-LD structured data found', message: 'No JSON-LD structured data was found in the initial HTML.', url, evidence: 'JSON-LD script count: 0', whyItMatters: 'Relevant structured data can help search engines understand eligible page entities.', recommendation: 'Add only schema types that accurately describe the page and business.', implementationGuidance: 'Generate valid JSON-LD server-side and validate it before publishing.' }));
  for (const message of invalid) findings.push(makeFinding({ code: 'invalid_structured_data', severity: 'ERROR', category: 'STRUCTURED_DATA', title: 'Structured data is invalid', message, url, evidence: message, whyItMatters: 'Invalid structured data cannot reliably be interpreted by search engines.', recommendation: 'Fix JSON syntax and required @context/@type properties.', implementationGuidance: 'Validate each JSON-LD block as JSON and verify its schema properties against the page content.' }));
  for (const message of semantic) findings.push(makeFinding({ code: 'structured_data_semantic_issue', severity: 'INFO', category: 'STRUCTURED_DATA', title: 'Structured data needs semantic review', message, url, evidence: message, whyItMatters: 'Valid JSON syntax does not guarantee that a schema describes the page accurately or is eligible for a Google rich result.', recommendation: 'Review the schema properties and entity relationships against the visible page content.', implementationGuidance: 'Treat this as a schema.org validation signal; Google rich-result eligibility must be checked separately against Google documentation.' }));
  return { scripts: scripts.length, types: [...new Set(types.map(String))], findings, status: !scripts.length ? 'NOT_FOUND' : (invalid.length ? 'SYNTAX_INVALID' : (semantic.length ? 'SEMANTIC_ISSUES' : 'SYNTAX_VALID')) };
}

export function inspectSeoPage(html, url, metadata = {}) {
  const source = String(html || '');
  const title = textContent(source.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '');
  const metaTags = [...source.matchAll(/<meta\b[^>]*>/gi)].map((match) => match[0]);
  const description = metaTags.map((tag) => ({ name: attribute(tag, 'name').toLowerCase(), content: attribute(tag, 'content') })).find((item) => item.name === 'description')?.content || '';
  const robotsMeta = metaTags.find((tag) => attribute(tag, 'name').toLowerCase() === 'robots')?.match(/content\s*=\s*["']([^"']*)["']/i)?.[1] || '';
  const viewport = metaTags.some((tag) => attribute(tag, 'name').toLowerCase() === 'viewport');
  const language = /<html\b[^>]*\blang\s*=\s*["'][^"']+["']/i.test(source);
  const headingMatches = [...source.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi)];
  const headingLevels = headingMatches.map((match) => Number(match[1]));
  const headings = headingMatches.length;
  const h1Count = headingLevels.filter((level) => level === 1).length;
  const images = [...source.matchAll(/<img\b([^>]*)>/gi)].map((match) => match[1] || '');
  const missingAlt = images.filter((attributes) => !/\balt\s*=/i.test(attributes) && !/aria-hidden\s*=\s*["']true["']/i.test(attributes)).length;
  const emptyAlt = images.filter((attributes) => /\balt\s*=\s*["']\s*["']/i.test(attributes)).length;
  const linkTags = [...source.matchAll(/<a\b([^>]*)href\s*=\s*["']([^"']+)["'][^>]*>/gi)];
  const pageUrl = (() => { try { return new URL(url); } catch { return null; } })();
  let internalLinks = 0;
  let externalLinks = 0;
  let nofollowLinks = 0;
  for (const match of linkTags) {
    try {
      const link = new URL(match[2], pageUrl || undefined);
      if (pageUrl && link.hostname === pageUrl.hostname) internalLinks += 1;
      else externalLinks += 1;
      if (/\bnofollow\b/i.test(attribute(match[1], 'rel'))) nofollowLinks += 1;
    } catch { /* malformed links are handled by the crawler's boundary checks */ }
  }
  const canonicalTags = [...source.matchAll(/<link\b[^>]*>/gi)].map((match) => match[0]).filter((tag) => attribute(tag, 'rel').toLowerCase().split(/\s+/).includes('canonical'));
  const canonical = attribute(canonicalTags[0], 'href');
  const canonicalUrl = canonical && pageUrl ? normalizedSeoUrl(canonical, pageUrl) : null;
  const canonicalValid = Boolean(canonicalUrl && /^https?:\/\//i.test(canonicalUrl));
  const structured = inspectStructuredData(source, url);
  const robotsTokens = robotsMeta.toLowerCase().split(',').map((item) => item.trim()).filter(Boolean);
  const renderStatus = metadata.renderStatus || 'INITIAL_HTML';
  const renderedEvidence = renderedDocumentEvidence(source);
  const meaningfulBodyText = visibleTextFromHtml(source);
  const textWords = meaningfulBodyText.split(/\s+/).filter(Boolean).length;
  const jsLikely = /<div\b[^>]*(?:id|class)=["'][^"']*(?:app|root|__next|gatsby)[^"']*["'][^>]*>\s*<\/div>/i.test(source) || (/<script\b[^>]+src=/i.test(source) && headings === 0);
  const bodyText = meaningfulBodyText;
  const findings = [];

  if (['FAILED', 'UNAVAILABLE', 'NOT_ENABLED', 'TIME_LIMIT'].includes(renderStatus) || (renderStatus === 'RENDERED' && !validateRenderedHtml(source).valid)) {
    const errorCategory = metadata.renderErrorCategory || (renderStatus === 'RENDERED' ? 'rendered_content_empty' : 'renderer_unavailable');
    const reason = metadata.renderError || (renderStatus === 'RENDERED' ? 'Rendered HTML was empty or missing a usable body.' : `Renderer status: ${renderStatus}.`);
    findings.push(makeFinding({ code: 'rendered_dom_unavailable', severity: 'WARNING', category: 'TECHNICAL', title: 'Rendered DOM could not be extracted', message: 'The browser renderer did not produce an extractable document for this page.', url, evidence: `Render status: ${renderStatus}; category: ${errorCategory}; reason: ${reason}`, recommendation: 'Retry the rendered audit after the page has completed hydration, or fix the renderer/page load failure.' }));
  }

  if (!title) findings.push(makeFinding({ code: 'missing_title', severity: 'ERROR', category: 'ON_PAGE', title: 'Page title is missing', message: 'Page title is missing.', url, evidence: 'Title length: 0 characters', whyItMatters: 'The title is a primary search result and browser context signal.', recommendation: 'Add a unique, descriptive title for this page.', implementationGuidance: 'Render one <title> element in the document head and keep it specific to the page.' }));
  if (title.length > 60) findings.push(makeFinding({ code: 'title_too_long', severity: 'WARNING', category: 'ON_PAGE', title: 'Page title is long', message: 'The page title is longer than 60 characters.', url, evidence: `Title length: ${title.length} characters`, recommendation: 'Shorten the title while preserving the primary topic and business context.' }));
  if (!description) findings.push(makeFinding({ code: 'missing_description', severity: 'WARNING', category: 'ON_PAGE', title: 'Meta description is missing', message: 'Meta description is missing.', url, evidence: 'Description length: 0 characters', whyItMatters: 'A useful description can improve search-result clarity and click-through decisions.', recommendation: 'Add a unique description that summarizes the page accurately.', implementationGuidance: 'Render one name="description" meta tag with a concise, page-specific description.' }));
  if (description.length > 160) findings.push(makeFinding({ code: 'description_too_long', severity: 'WARNING', category: 'ON_PAGE', title: 'Meta description is long', message: 'The meta description is longer than 160 characters.', url, evidence: `Description length: ${description.length} characters`, recommendation: 'Shorten the description to the most useful page-specific information.' }));
  if (!headings) {
    const rendered = renderStatus === 'RENDERED';
    const shell = /<div\b[^>]*(?:id|class)=["'][^"']*(?:app|root|__next|gatsby)[^"']*["'][^>]*>\s*<\/div>/i.test(source) || (/<script\b[^>]+src=/i.test(source) && headings === 0);
    findings.push(makeFinding({ code: rendered ? 'missing_headings' : (shell ? 'headings_not_evaluated' : 'missing_headings'), severity: 'WARNING', category: 'ON_PAGE', title: rendered ? 'Headings are missing from the rendered DOM' : (shell ? 'Headings could not be evaluated' : 'Headings are missing'), message: rendered ? 'The rendered DOM contains no heading elements.' : (shell ? 'JavaScript-rendered headings could not be evaluated from the initial HTML.' : 'No heading elements were found in the fetched HTML.'), url, evidence: rendered ? `Rendered heading count: ${renderedEvidence.headings}` : (shell ? 'The initial HTML appears to be a JavaScript application shell.' : 'Heading count: 0'), whyItMatters: 'Headings help users and crawlers understand page structure; client-rendered content requires a rendered audit to verify.', recommendation: rendered ? 'Add a clear heading hierarchy to the rendered page.' : (shell ? 'Run a rendered audit or server-render the primary page headings.' : 'Add a clear heading hierarchy to the page.'), implementationGuidance: 'Use one descriptive H1 and logically nested H2-H6 headings.' }));
  } else {
    if (h1Count === 0) findings.push(makeFinding({ code: 'missing_h1', severity: 'WARNING', category: 'ON_PAGE', title: 'H1 heading is missing', message: 'The page has headings but no H1 heading.', url, evidence: `Heading levels: ${headingLevels.join(', ')}`, recommendation: 'Add one descriptive H1 that identifies the page topic.' }));
    if (h1Count > 1) findings.push(makeFinding({ code: 'multiple_h1', severity: 'WARNING', category: 'ON_PAGE', title: 'Multiple H1 headings found', message: 'The page contains more than one H1 heading.', url, evidence: `H1 count: ${h1Count}`, recommendation: 'Use one primary H1 and reserve lower levels for subsections.' }));
    if (headingLevels.some((level, index) => index > 0 && level - headingLevels[index - 1] > 1)) findings.push(makeFinding({ code: 'heading_hierarchy_skipped', severity: 'WARNING', category: 'ON_PAGE', title: 'Heading hierarchy skips a level', message: 'Heading levels skip one or more levels.', url, evidence: `Heading levels: ${headingLevels.join(' → ')}`, recommendation: 'Nest headings in a logical order without skipping levels.' }));
  }
  if (missingAlt) findings.push(makeFinding({ code: 'missing_image_alt', severity: 'WARNING', category: 'ON_PAGE', title: 'Images are missing alternative text', message: `${missingAlt} image(s) are missing alternative text.`, url, evidence: `Images: ${images.length}; missing alt: ${missingAlt}`, whyItMatters: 'Alternative text improves accessibility and gives search engines context about meaningful images.', recommendation: 'Add concise, accurate alt text to meaningful images; keep decorative images explicitly decorative.', implementationGuidance: 'Set alt text on each meaningful image and use alt="" only for purely decorative images.' }));
  if (emptyAlt) findings.push(makeFinding({ code: 'empty_image_alt', severity: 'INFO', category: 'ON_PAGE', title: 'Images have empty alternative text', message: `${emptyAlt} image(s) have empty alternative text and should be decorative.`, url, evidence: `Empty alt attributes: ${emptyAlt}`, recommendation: 'Confirm empty alt attributes are intentional for decorative images.' }));
  if (!viewport) findings.push(makeFinding({ code: 'missing_viewport', severity: 'WARNING', category: 'TECHNICAL', title: 'Viewport configuration is missing', message: 'A responsive viewport meta tag was not found.', url, evidence: 'Viewport meta tag: missing', whyItMatters: 'Without viewport configuration, mobile browsers may render the page at an impractical layout width.', recommendation: 'Add a responsive viewport meta tag.', implementationGuidance: 'Render <meta name="viewport" content="width=device-width, initial-scale=1">.' }));
  if (!language) findings.push(makeFinding({ code: 'missing_html_language', severity: 'INFO', category: 'ON_PAGE', title: 'Document language is not declared', message: 'The HTML element does not declare a language.', url, evidence: 'html[lang]: missing', recommendation: 'Declare the primary document language on the HTML element.' }));
  if (!canonical) findings.push(makeFinding({ code: 'missing_canonical', severity: 'INFO', category: 'TECHNICAL', title: 'Canonical URL is missing', message: 'Canonical URL was not found.', url, evidence: 'Canonical link: missing', recommendation: 'Add a canonical URL when the page has a preferred indexable URL.', implementationGuidance: 'Render one rel="canonical" link using the preferred absolute URL.' }));
  else if (!canonicalValid) findings.push(makeFinding({ code: 'invalid_canonical', severity: 'ERROR', category: 'TECHNICAL', title: 'Canonical URL is invalid', message: 'The canonical link is not a valid HTTP or HTTPS URL resolved against the audited page.', url, evidence: `Canonical: ${canonical}`, recommendation: 'Use one absolute or valid relative HTTP(S) canonical URL.' }));
  else if (canonicalTags.length > 1) findings.push(makeFinding({ code: 'multiple_canonical', severity: 'WARNING', category: 'TECHNICAL', title: 'Multiple canonical URLs found', message: 'More than one rel="canonical" link was found.', url, evidence: `Canonical links: ${canonicalTags.length}`, recommendation: 'Render exactly one canonical URL and remove conflicting declarations.' }));
  else if (pageUrl && canonicalUrl !== normalizedSeoUrl(pageUrl)) findings.push(makeFinding({ code: 'canonical_mismatch', severity: 'INFO', category: 'TECHNICAL', title: 'Canonical URL points to an alternate URL', message: 'The canonical URL differs from the audited URL; this is not inherently an error and should be verified against the page content.', url, evidence: `Audited: ${normalizedSeoUrl(pageUrl)}; canonical: ${canonicalUrl}`, recommendation: 'Keep the alternate canonical only when this page is an intentional duplicate or alias; otherwise make the canonical self-referencing.' }));
  if (pageUrl && canonicalUrl && new URL(canonicalUrl).hostname !== pageUrl.hostname) findings.push(makeFinding({ code: 'canonical_cross_domain', severity: 'WARNING', category: 'TECHNICAL', title: 'Canonical points to another hostname', message: 'The canonical URL points outside the audited hostname.', url, evidence: `Canonical: ${canonicalUrl}`, recommendation: 'Verify cross-domain canonical ownership and use it only for an intentional syndicated or duplicate page.' }));
  if (robotsTokens.some((token) => token === 'noindex' || token.startsWith('noindex '))) findings.push(makeFinding({ code: 'page_noindex', severity: 'ERROR', category: 'TECHNICAL', title: 'Page is marked noindex', message: 'The page has a noindex robots directive.', url, evidence: `Robots meta: ${robotsMeta}`, whyItMatters: 'A noindex directive tells compliant crawlers not to include the page in search results.', recommendation: 'Remove noindex only if this page is intended to be discoverable.' }));
  if (robotsTokens.some((token) => token === 'nofollow' || token.startsWith('nofollow '))) findings.push(makeFinding({ code: 'page_nofollow', severity: 'INFO', category: 'TECHNICAL', title: 'Page is marked nofollow', message: 'The page has a nofollow robots directive.', url, evidence: `Robots meta: ${robotsMeta}`, recommendation: 'Confirm that search engines should not follow links from this page.' }));
  if (metadata.responseSize > 1_000_000) findings.push(makeFinding({ code: 'large_html_document', severity: 'WARNING', category: 'PERFORMANCE', title: 'HTML document is large', message: 'The HTML document is larger than 1 MB.', url, evidence: `HTML response size: ${metadata.responseSize} bytes`, recommendation: 'Reduce initial HTML payload size and defer non-critical content.' }));
  if (Number(metadata.responseTimeMs) > 2_000) findings.push(makeFinding({ code: 'slow_html_response', severity: 'WARNING', category: 'PERFORMANCE', title: 'HTML response is slow', message: 'The measured HTML response took more than two seconds.', url, evidence: `Response time: ${metadata.responseTimeMs} ms`, recommendation: 'Measure server-side latency and reduce time to first byte for this page.' }));
  findings.push(...structured.findings);

  const score = Math.max(0, 100 - findings.reduce((total, item) => total + findingPenalty(item), 0));
  return { title, description, titleLength: title.length, descriptionLength: description.length, headings, headingLevels, h1Count, images: images.length, missingAlt, emptyAlt, internalLinks, externalLinks, nofollowLinks, wordCount: textWords, contentFingerprint: bodyText ? fingerprint(bodyText) : null, canonical: canonical || null, canonicalUrl, canonicalCount: canonicalTags.length, canonicalValid, robotsMeta, indexable: !robotsTokens.some((token) => token === 'noindex' || token.startsWith('noindex ')), viewport, language, jsLikely, renderStatus, renderError: metadata.renderError || null, renderErrorCategory: metadata.renderErrorCategory || null, renderedVisibleWords: renderedEvidence.visibleWords, renderedHeadingCount: renderedEvidence.headings, openGraph: metaTags.some((tag) => /^og:/i.test(attribute(tag, 'property'))), twitterCard: metaTags.some((tag) => /^twitter:/i.test(attribute(tag, 'name'))), structured: structured.scripts > 0, structuredDataScripts: structured.scripts, structuredDataTypes: structured.types, structuredStatus: structured.status, responseTimeMs: metadata.responseTimeMs ?? null, cacheControl: metadata.cacheControl ?? null, compression: metadata.contentEncoding ?? null, score, findings, recommendations: [...new Set(findings.filter((item) => !nonScoringFindings.has(item.code)).map((item) => item.recommendation))], url };
}

function duplicateFindings(pages, field, code, label) {
  const groups = new Map();
  for (const page of pages) {
    if (page.indexable === false) continue;
    const value = normalizedText(page[field]);
    if (value) groups.set(value, [...(groups.get(value) || []), page]);
  }
  for (const group of groups.values()) if (group.length > 1) {
    const affectedUrls = group.map((page) => page.url).slice(0, 50);
    group[0].findings.push(makeFinding({ code, severity: 'WARNING', category: 'ON_PAGE', title: `Duplicate ${label} across pages`, message: `${group.length} indexable pages share the same ${label}.`, url: group[0].url, evidence: `${label}: ${group[0][field]}; affected URLs: ${affectedUrls.join(', ')}`, whyItMatters: 'Duplicate metadata makes it harder for search engines to distinguish page intent.', recommendation: `Write a unique ${label} for each affected page.`, implementationGuidance: 'Generate metadata from each page’s own primary topic rather than reusing one site-wide value.' }));
  }
}

function categoryScore(findings, category, denominator) {
  const items = findings.filter((finding) => finding.category === category);
  if (!items.length) return null;
  return Math.max(0, Math.min(100, Math.round(100 - items.reduce((total, item) => total + findingPenalty(item), 0) / Math.max(1, denominator))));
}

function measuredCategoryScore(findings, category, denominator, measured) {
  const score = categoryScore(findings, category, denominator);
  return score === null && measured ? 100 : score;
}

function duplicateContentFindings(pages) {
  const groups = new Map();
  for (const page of pages) {
    if (page.indexable === false || !page.contentFingerprint) continue;
    groups.set(page.contentFingerprint, [...(groups.get(page.contentFingerprint) || []), page]);
  }
  for (const group of groups.values()) if (group.length > 1) group[0].findings.push(makeFinding({
    code: 'duplicate_content', severity: 'WARNING', category: 'ON_PAGE', title: 'Duplicate page content across routes',
    message: `${group.length} indexable pages have the same normalized page-specific content.`, url: group[0].url,
    evidence: `Matching URLs: ${group.map((item) => item.url).slice(0, 50).join(', ')}`,
    whyItMatters: 'Duplicate content makes page intent ambiguous and can dilute crawl and indexing signals.',
    recommendation: 'Consolidate duplicate pages, add genuinely unique content, or use a verified canonical relationship.',
  }));
}

export function analyzeCrawl(crawl) {
  const pages = (crawl?.pages || []).map((page) => {
    const url = page.url.toString();
    const base = { url, status: page.status, depth: page.depth, contentType: page.contentType, responseSize: page.responseSize ?? null, responseTimeMs: page.responseTimeMs ?? null, tls: page.tls ?? null, renderStatus: page.renderStatus || 'NOT_REQUESTED', renderError: page.renderError || null, renderErrorCategory: page.renderErrorCategory || null, renderTimeMs: page.renderTimeMs ?? null, renderedUrl: page.renderedUrl || null, renderedExtraction: page.renderedExtraction || null, redirectCount: page.redirects?.length ?? 0, redirects: page.redirects || [] };
    if (!page.contentType?.includes('text/html') || page.status < 200 || page.status >= 400) {
      const findings = page.status < 200 || page.status >= 400 ? [makeFinding({ code: page.crawlError === 'redirect_loop' ? 'redirect_loop' : 'http_status_error', severity: 'ERROR', category: 'TECHNICAL', title: page.crawlError === 'redirect_loop' ? 'Redirect loop detected' : 'Page returned an error status', message: page.crawlError === 'redirect_loop' ? 'The URL exceeded the safe redirect limit.' : `The page returned HTTP ${page.status}.`, url, evidence: page.error || `HTTP status: ${page.status}`, whyItMatters: 'Error responses and redirect loops cannot reliably serve indexable page content.', recommendation: 'Fix the redirect chain or response and point internal links directly to the final URL.' })] : [];
      return { ...base, title: '', description: '', headings: null, score: null, findings, recommendations: findings.map((item) => item.recommendation) };
    }
    const inspected = inspectSeoPage(page.text, url, { responseSize: page.responseSize, responseTimeMs: page.responseTimeMs, cacheControl: page.headers?.cacheControl, contentEncoding: page.headers?.contentEncoding, renderStatus: page.renderStatus, renderError: page.renderError, renderErrorCategory: page.renderErrorCategory });
    if (page.renderedUrl && normalizedSeoUrl(page.renderedUrl) !== normalizedSeoUrl(url)) inspected.findings.push(makeFinding({ code: 'rendered_route_redirect', severity: 'INFO', category: 'TECHNICAL', title: 'Rendered route navigated to another URL', message: 'The browser-rendered page ended at a different URL than the crawled response.', url, evidence: `Crawled: ${normalizedSeoUrl(url)}; rendered: ${normalizedSeoUrl(page.renderedUrl)}`, recommendation: 'Verify that this client-side redirect is intentional and that the final URL has the correct metadata and canonical.' }));
    return { ...base, ...inspected };
  });
  const htmlPages = pages.filter((page) => page.score !== null);
  duplicateFindings(htmlPages, 'title', 'duplicate_title', 'title');
  duplicateFindings(htmlPages, 'description', 'duplicate_description', 'meta description');
  duplicateContentFindings(htmlPages);
  const globalFindings = [];
  if ((crawl?.brokenLinks || []).length) globalFindings.push(makeFinding({ code: 'broken_links', severity: 'ERROR', category: 'TECHNICAL', title: 'Broken internal links found', message: `${crawl.brokenLinks.length} internal link(s) returned an error.`, evidence: crawl.brokenLinks.slice(0, 10).map((item) => `${item.status} ${item.url}`).join('; '), whyItMatters: 'Broken links harm navigation and waste crawl resources.', recommendation: 'Update or remove broken internal links and verify the destination status.' }));
  if ((crawl?.pages || []).some((page) => (page.redirects || []).length > 1)) globalFindings.push(makeFinding({ code: 'redirect_chain', severity: 'WARNING', category: 'TECHNICAL', title: 'Redirect chain detected', message: 'One or more crawled URLs required multiple redirects.', evidence: `${crawl.pages.filter((page) => (page.redirects || []).length > 1).length} URL(s) used more than one redirect`, recommendation: 'Point links and sitemap entries directly to the final canonical URL.' }));
  if (crawl?.robotsStatus === 'MISSING') globalFindings.push(makeFinding({ code: 'robots_missing', severity: 'INFO', category: 'TECHNICAL', title: 'robots.txt is missing', message: 'robots.txt was not found at the site root.', evidence: 'robots.txt response: 404', recommendation: 'Add robots.txt when the site needs explicit crawl guidance.' }));
  if (crawl?.robotsStatus === 'UNAVAILABLE') globalFindings.push(makeFinding({ code: 'robots_unavailable', severity: 'WARNING', category: 'TECHNICAL', title: 'robots.txt could not be verified', message: 'robots.txt could not be verified during this audit.', evidence: crawl.robotsError || 'robots.txt request failed', recommendation: 'Make robots.txt consistently reachable and valid.' }));
  if (crawl?.sitemapStatus === 'MISSING') globalFindings.push(makeFinding({ code: 'sitemap_missing', severity: 'INFO', category: 'TECHNICAL', title: 'XML sitemap was not found', message: 'No valid XML sitemap was discovered from robots.txt or /sitemap.xml.', evidence: 'Sitemap candidates checked: robots.txt declarations and /sitemap.xml', recommendation: 'Publish and reference an XML sitemap for indexable URLs.' }));
  if (crawl?.sitemapStatus === 'INVALID') globalFindings.push(makeFinding({ code: 'sitemap_invalid', severity: 'ERROR', category: 'TECHNICAL', title: 'XML sitemap is invalid', message: 'A sitemap was found but its XML structure could not be validated.', evidence: crawl.sitemapError || 'Missing urlset or sitemapindex root', recommendation: 'Fix the sitemap XML and ensure every loc is a safe canonical URL.' }));
  if (crawl?.sitemapStatus === 'UNAVAILABLE') globalFindings.push(makeFinding({ code: 'sitemap_unavailable', severity: 'WARNING', category: 'TECHNICAL', title: 'XML sitemap could not be verified', message: 'A sitemap candidate could not be fetched during this audit.', evidence: crawl.sitemapError || 'Sitemap request failed', recommendation: 'Make the sitemap consistently reachable to crawlers.' }));
  if (crawl?.httpsStatus === 'UNAVAILABLE') globalFindings.push(makeFinding({ code: 'https_unavailable', severity: 'ERROR', category: 'TECHNICAL', title: 'HTTPS could not be verified', message: 'The HTTPS version of the audited domain could not be verified.', evidence: crawl.httpsError || 'HTTPS request failed', recommendation: 'Serve the site over valid HTTPS and redirect HTTP to HTTPS.' }));
  if ((crawl?.brokenExternalLinks || []).length) globalFindings.push(makeFinding({ code: 'broken_external_links', severity: 'WARNING', category: 'TECHNICAL', title: 'Broken external links found', message: `${crawl.brokenExternalLinks.length} external link(s) could not be verified or returned an error.`, evidence: crawl.brokenExternalLinks.slice(0, 10).map((item) => `${item.status ?? 'unreachable'} ${item.url}`).join('; '), recommendation: 'Review external links and remove or update destinations that are no longer reachable.' }));
  const findings = [...pages.flatMap((page) => page.findings), ...globalFindings];
  const uniqueFindings = [...new Map(findings.map((finding) => [`${finding.code}|${finding.url || ''}`, finding])).values()];
  const pageScore = htmlPages.length ? htmlPages.reduce((sum, page) => sum + page.score, 0) / htmlPages.length : null;
  const globalPenalty = globalFindings.reduce((total, finding) => total + findingPenalty(finding), 0);
  const score = pageScore === null ? null : Math.max(0, Math.min(100, Math.round(pageScore - globalPenalty)));
  const measuredChecks = htmlPages.length * 8 + (crawl?.robotsStatus ? 1 : 0) + (crawl?.sitemapStatus ? 1 : 0) + (crawl?.httpsStatus ? 1 : 0);
  const unavailableChecks = htmlPages.reduce((total, page) => total + (['UNAVAILABLE', 'NOT_ENABLED', 'FAILED', 'TIME_LIMIT'].includes(page.renderStatus) ? 1 : 0), 0);
  const coverage = { measuredChecks, unavailableChecks, totalChecks: measuredChecks + unavailableChecks, percentage: measuredChecks + unavailableChecks ? Math.round((measuredChecks / (measuredChecks + unavailableChecks)) * 100) : 0, renderedPages: htmlPages.filter((page) => page.renderStatus === 'RENDERED').length, initialHtmlPages: htmlPages.filter((page) => page.renderStatus !== 'RENDERED').length };
  const reportedScore = unavailableChecks ? null : score;
  const scoreBreakdown = {
    overall: reportedScore,
    technical: categoryScore(uniqueFindings, 'TECHNICAL', Math.max(1, htmlPages.length)),
    onPage: categoryScore(uniqueFindings, 'ON_PAGE', Math.max(1, htmlPages.length)),
    structuredData: categoryScore(uniqueFindings, 'STRUCTURED_DATA', Math.max(1, htmlPages.length)),
    performance: measuredCategoryScore(uniqueFindings, 'PERFORMANCE', Math.max(1, htmlPages.length), htmlPages.some((page) => page.responseSize !== null || page.responseTimeMs !== null)),
    local: null,
    indexability: measuredCategoryScore(uniqueFindings, 'TECHNICAL', Math.max(1, htmlPages.length), htmlPages.some((page) => page.canonicalCount !== undefined || page.robotsMeta !== undefined)),
    contentQuality: measuredCategoryScore(uniqueFindings, 'ON_PAGE', Math.max(1, htmlPages.length), htmlPages.some((page) => page.wordCount !== undefined)),
    scoringVersion: '3.0.0',
    coverage,
    measuredCategories: ['TECHNICAL', 'ON_PAGE', 'STRUCTURED_DATA', ...(uniqueFindings.some((item) => item.category === 'PERFORMANCE') ? ['PERFORMANCE'] : [])],
  };
  return { pages, findings: uniqueFindings, recommendations: [...new Set(uniqueFindings.filter((item) => !nonScoringFindings.has(item.code)).map((item) => item.recommendation))], score: reportedScore, rawScore: score, scoreBreakdown, coverage, scoreVersion: '3.0.0', crawlStatus: pages.some((page) => page.status < 200 || page.status >= 400 || !page.contentType?.includes('text/html')) ? (htmlPages.length ? 'PARTIAL' : 'FAILED') : 'COMPLETED' };
}
