const layoutElementPattern = /<(header|nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const layoutAttributePattern = /<([a-z][\w:-]*)\b([^>]*(?:id|class)\s*=\s*["'][^"']*(?:cookie|banner|breadcrumb|footer|header|menu|navigation|sidebar)[^"']*["'][^>]*)>[\s\S]*?<\/\1\s*>/gi;

function decodeEntities(value) {
  return String(value || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#x([\da-f]+);/gi, (_, value) => String.fromCodePoint(Number.parseInt(value, 16)))
    .replace(/&#(\d+);/g, (_, value) => String.fromCodePoint(Number(value)));
}

function stripNonVisibleMarkup(html) {
  return String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<head\b[\s\S]*?<\/head\s*>/gi, ' ');
}

export function visibleTextFromHtml(html, { excludeLayout = true } = {}) {
  let source = stripNonVisibleMarkup(html);
  if (excludeLayout) source = source.replace(layoutElementPattern, ' ').replace(layoutAttributePattern, ' ');
  return decodeEntities(source.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

export function renderedDocumentEvidence(html) {
  const source = String(html || '');
  const visibleText = visibleTextFromHtml(source);
  const body = source.match(/<body\b[^>]*>([\s\S]*?)<\/body\s*>/i)?.[1] || '';
  const title = decodeEntities(body ? (source.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1] || '') : '').replace(/\s+/g, ' ').trim();
  const headings = [...source.matchAll(/<h[1-6]\b[^>]*>[\s\S]*?<\/h[1-6]\s*>/gi)].length;
  const visibleWords = visibleText ? visibleText.split(/\s+/).filter(Boolean).length : 0;
  return {
    hasDocument: /<html\b/i.test(source) && /<body\b/i.test(source),
    hasBodyContent: Boolean(body.replace(/\s+/g, '').length),
    visibleText,
    visibleWords,
    headings,
    title,
  };
}

export function validateRenderedHtml(html) {
  const evidence = renderedDocumentEvidence(html);
  const valid = evidence.hasDocument && evidence.hasBodyContent && (evidence.visibleWords >= 3 || evidence.headings > 0);
  return valid
    ? { valid: true, evidence }
    : { valid: false, evidence, reason: !evidence.hasDocument ? 'rendered_document_missing_html_or_body' : 'rendered_document_has_no_extractable_content' };
}

