import dns from 'node:dns/promises';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { validateRenderedHtml } from './seoRenderedDocumentService.js';

const USER_AGENT = 'GMBOT-SEO-Audit/1.0';

function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason || Object.assign(new Error('The SEO audit was aborted.'), { code: 'seo_audit_aborted' });
}

function hostValue(host) {
  return String(host || '').toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
}

function ipv4Value(value) {
  const parts = String(value).split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => Number(part));
  if (octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return (((octets[0] * 256 + octets[1]) * 256 + octets[2]) * 256) + octets[3];
}

function parseIpv6(value) {
  let normalized = hostValue(value);
  if (normalized.includes('.')) {
    const separator = normalized.lastIndexOf(':');
    const ipv4 = ipv4Value(normalized.slice(separator + 1));
    if (separator < 0 || ipv4 === null) return null;
    normalized = `${normalized.slice(0, separator)}:${((ipv4 >>> 16) & 0xffff).toString(16)}:${(ipv4 & 0xffff).toString(16)}`;
  }
  const compression = normalized.indexOf('::');
  if (compression !== -1 && compression !== normalized.lastIndexOf('::')) return null;
  const parseParts = (part) => (part ? part.split(':').map((item) => Number.parseInt(item, 16)) : []);
  const validParts = (parts) => parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 0xffff);
  if (compression === -1) {
    const parts = parseParts(normalized);
    if (parts.length !== 8 || !validParts(parts)) return null;
    return parts.reduce((total, part) => (total << 16n) | BigInt(part), 0n);
  }
  const head = parseParts(normalized.slice(0, compression));
  const tail = parseParts(normalized.slice(compression + 2));
  const missing = 8 - head.length - tail.length;
  if (missing < 1 || !validParts(head) || !validParts(tail)) return null;
  return [...head, ...Array(missing).fill(0), ...tail].reduce((total, part) => (total << 16n) | BigInt(part), 0n);
}

function ipv4Reserved(value) {
  const first = Math.floor(value / 0x1000000);
  const second = Math.floor(value / 0x10000) % 256;
  const third = Math.floor(value / 0x100) % 256;
  return first === 0 || first === 10 || first === 127 || first >= 224 ||
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 192 && second === 0 && third === 0) ||
    (first === 192 && second === 0 && third === 2) ||
    (first === 192 && second === 31 && third === 196) ||
    (first === 198 && (second === 18 || second === 19 || (second === 51 && third === 100))) ||
    (first === 203 && second === 0 && third === 113) || first >= 240;
}

function ipv6Reserved(value) {
  if (value === null || value === 0n || value === 1n) return true;
  if ((value >> 32n) === 0xffffn) return ipv4Reserved(Number(value & 0xffffffffn));
  if ((value >> 32n) === 0n) return true;
  if ((value >> 121n) === 0x7en) return true;
  if ((value >> 118n) === 0x3fan) return true;
  if ((value >> 118n) === 0x3fbn) return true;
  if ((value >> 120n) === 0xffn) return true;
  if ((value >> 96n) === 0x20010db8n) return true;
  if ((value >> 100n) === 0x2001001n || (value >> 100n) === 0x2001002n) return true;
  if ((value >> 64n) === 0x0100000000000000n) return true;
  if ((value >> 108n) === 0x3fff0n) return true;
  return false;
}

export function isPublicAddress(address) {
  const value = hostValue(address);
  const family = net.isIP(value);
  if (family === 4) {
    const numeric = ipv4Value(value);
    return numeric !== null && !ipv4Reserved(numeric);
  }
  if (family === 6) return !ipv6Reserved(parseIpv6(value));
  return false;
}

const privateHost = (host) => {
  const value = hostValue(host);
  if (value === 'localhost' || value.endsWith('.localhost') || value.endsWith('.local') || value.endsWith('.internal')) return true;
  const family = net.isIP(value);
  return family > 0 && !isPublicAddress(value);
};

async function resolvePublicAddresses(url, { signal } = {}) {
  throwIfAborted(signal);
  const hostname = hostValue(url.hostname);
  if (privateHost(hostname)) throw Object.assign(new Error('The website resolves to a non-public network.'), { status: 400 });
  let records;
  try { records = await dns.lookup(hostname, { all: true, verbatim: true, signal }); }
  catch (error) { throwIfAborted(signal); throw Object.assign(new Error('The website hostname could not be resolved.'), { status: 400, cause: error }); }
  throwIfAborted(signal);
  const addresses = records.map((record) => record.address).filter(Boolean);
  if (!addresses.length || addresses.some((address) => !isPublicAddress(address))) throw Object.assign(new Error('The website resolves to a non-public network.'), { status: 400 });
  return addresses;
}

export async function safePublicUrl(input, { signal } = {}) {
  throwIfAborted(signal);
  if (typeof input !== 'string') throw Object.assign(new Error('Use a valid HTTP or HTTPS website URL.'), { status: 400 });
  let url;
  try { url = new URL(input); } catch { throw Object.assign(new Error('Use a valid HTTP or HTTPS website URL.'), { status: 400 }); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || privateHost(url.hostname)) throw Object.assign(new Error('Only public HTTPS or HTTP websites are allowed.'), { status: 400 });
  await resolvePublicAddresses(url, { signal });
  url.hash = '';
  return url;
}

function responseHeaders(headers) {
  return { get: (name) => headers[String(name).toLowerCase()] || null };
}

export async function publicRequest(url, { timeoutMs = 8_000, maxBytes = 2_000_000, signal } = {}) {
  const started = Date.now();
  throwIfAborted(signal);
  const [destination] = await resolvePublicAddresses(url, { signal });
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    let settled = false;
    const request = transport.request({
      hostname: destination,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: `${url.pathname || '/'}${url.search}`,
      ...(url.protocol === 'https:' ? { servername: hostValue(url.hostname) } : {}),
      headers: { host: url.host, 'user-agent': USER_AGENT },
      timeout: timeoutMs,
      signal,
    }, (response) => {
      const chunks = [];
      let total = 0;
      response.on('data', (chunk) => {
        total += chunk.length;
        if (total <= maxBytes) chunks.push(chunk);
        else response.destroy(Object.assign(new Error('The response is too large to audit.'), { status: 422 }));
      });
      response.on('end', () => {
        if (settled) return;
        settled = true;
        const compressedBody = Buffer.concat(chunks);
        let body = compressedBody;
        const encoding = String(response.headers['content-encoding'] || '').toLowerCase();
        try {
          if (encoding.includes('br')) body = zlib.brotliDecompressSync(compressedBody);
          else if (encoding.includes('gzip')) body = zlib.gunzipSync(compressedBody);
          else if (encoding.includes('deflate')) body = zlib.inflateSync(compressedBody);
        } catch (error) {
          reject(Object.assign(new Error('The response content could not be decompressed.'), { code: 'seo_response_decode_failed', cause: error }));
          return;
        }
        const tls = url.protocol === 'https:' ? {
          authorized: response.socket?.authorized ?? null,
          protocol: response.socket?.getProtocol?.() ?? null,
        } : null;
        resolve({ status: response.statusCode || 0, headers: responseHeaders(response.headers), ok: (response.statusCode || 0) >= 200 && (response.statusCode || 0) < 300, size: total, body, responseTimeMs: Date.now() - started, tls, text: async () => body.toString('utf8') });
      });
      response.on('error', (error) => { if (!settled) { settled = true; reject(error); } });
    });
    request.on('timeout', () => request.destroy(Object.assign(new Error('The website request timed out.'), { status: 504 })));
    request.on('error', (error) => { if (!settled) { settled = true; reject(error); } });
    request.end();
  });
}

export function sameBoundary(url, boundary, { allowProtocolUpgrade = false } = {}) {
  if (url.hostname.toLowerCase() !== boundary.hostname.toLowerCase()) return false;
  const defaultPort = (protocol) => protocol === 'https:' ? '443' : '80';
  const currentPort = url.port || defaultPort(url.protocol);
  const boundaryPort = boundary.port || defaultPort(boundary.protocol);
  if (currentPort === boundaryPort) return true;
  return allowProtocolUpgrade && !url.port && !boundary.port && new Set([url.protocol, boundary.protocol]).size === 2 && new Set([url.protocol, boundary.protocol]).has('http:') && new Set([url.protocol, boundary.protocol]).has('https:');
}

function blockedByRobots(robots, pathname) {
  const rules = [];
  let applies = false;
  for (const raw of String(robots || '').split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    if (!line) continue;
    const [name, ...rest] = line.split(':');
    const value = rest.join(':').trim();
    if (/^user-agent$/i.test(name)) applies = value === '*';
    else if (applies && /^(allow|disallow)$/i.test(name) && value) rules.push({ allow: /^allow$/i.test(name), value });
  }
  const matching = rules.filter((rule) => {
    const endAnchored = rule.value.endsWith('$');
    const value = endAnchored ? rule.value.slice(0, -1) : rule.value;
    const pattern = `^${value.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}${endAnchored ? '$' : ''}`;
    try { return new RegExp(pattern, 'i').test(pathname); } catch { return pathname.startsWith(value); }
  });
  if (!matching.length) return false;
  matching.sort((a, b) => b.value.length - a.value.length);
  return !matching[0].allow;
}

async function readRobots(origin, signal) {
  let url = await safePublicUrl(`${origin}/robots.txt`, { signal });
  for (let i = 0; i < 2; i += 1) {
    const response = await publicRequest(url, { timeoutMs: 4_000, maxBytes: 200_000, signal });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw Object.assign(new Error('robots.txt returned an invalid redirect.'), { status: 422 });
      const next = await safePublicUrl(new URL(location, url).toString(), { signal });
      if (!sameBoundary(next, new URL(origin), { allowProtocolUpgrade: true })) throw Object.assign(new Error('robots.txt redirected outside the approved domain.'), { status: 422 });
      url = next;
      continue;
    }
    if (response.status === 404) return { status: 'MISSING', rules: '' };
    if (!response.ok) return { status: 'UNAVAILABLE', rules: '', error: `robots.txt returned HTTP ${response.status}.` };
    return { status: 'CHECKED', rules: (await response.text()).slice(0, 200_000) };
  }
  throw Object.assign(new Error('Too many robots.txt redirects.'), { status: 422 });
}

async function discoverSitemap(origin, rules, signal) {
  const candidates = [...String(rules || '').split(/\r?\n/).map((line) => /^\s*sitemap\s*:\s*(\S+)/i.exec(line)?.[1]).filter(Boolean), `${origin}/sitemap.xml`];
  const queue = candidates.slice(0, 3);
  const seen = new Set();
  const urls = new Set();
  let status = 'MISSING';
  let error;
  while (queue.length && seen.size < 10 && urls.size < 1_000) {
    let url;
    try { url = await safePublicUrl(new URL(queue.shift(), `${origin}/`).toString(), { signal }); } catch (cause) { throwIfAborted(signal); error = cause.message; continue; }
    if (!sameBoundary(url, new URL(origin), { allowProtocolUpgrade: true }) || seen.has(url.toString())) continue;
    seen.add(url.toString());
    let response;
    try { response = await publicRequest(url, { timeoutMs: 4_000, maxBytes: 2_000_000, signal }); }
    catch (cause) { throwIfAborted(signal); status = 'UNAVAILABLE'; error = cause.message; continue; }
    if (response.status === 404) continue;
    if (!response.ok || (response.headers.get('content-type') || '').includes('html')) { status = 'UNAVAILABLE'; error = `Sitemap returned HTTP ${response.status}.`; continue; }
    const xml = (await response.text()).slice(0, 2_000_000);
    if (!/<(?:urlset|sitemapindex)\b/i.test(xml)) { status = 'INVALID'; error = 'Missing urlset or sitemapindex XML root.'; continue; }
    status = 'FOUND';
    const locations = [...xml.matchAll(/<loc[^>]*>\s*([^<]+?)\s*<\/loc>/gi)].map((match) => match[1].trim());
    if (/<sitemapindex\b/i.test(xml)) {
      for (const item of locations.slice(0, 10)) if (queue.length + seen.size < 10) queue.push(item);
      continue;
    }
    for (const item of locations) {
      try {
        const safe = await safePublicUrl(item, { signal });
        if (sameBoundary(safe, new URL(origin), { allowProtocolUpgrade: true })) urls.add(safe.toString());
      } catch { /* ignore unsafe sitemap entries */ }
      if (urls.size >= 1_000) break;
    }
  }
  return { urls: [...urls], status, error };
}

async function page(input, boundary, robots, signal) {
  let current = await safePublicUrl(input, { signal });
  const redirects = [];
  for (let i = 0; i < 4; i += 1) {
    if (!sameBoundary(current, boundary, { allowProtocolUpgrade: true }) || blockedByRobots(robots, current.pathname || '/')) throw Object.assign(new Error('The page is outside the approved crawl boundary.'), { status: 422 });
    const response = await publicRequest(current, { timeoutMs: 8_000, maxBytes: 2_000_000, signal });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw Object.assign(new Error('The website returned an invalid redirect.'), { status: 422 });
      const next = await safePublicUrl(new URL(location, current).toString(), { signal });
      if (!sameBoundary(next, boundary, { allowProtocolUpgrade: true })) throw Object.assign(new Error('The website redirected outside the approved domain.'), { status: 422 });
      redirects.push({ from: current.toString(), to: next.toString(), status: response.status });
      current = next;
      continue;
    }
    const contentType = response.headers.get('content-type') || '';
    return { url: current, status: response.status, contentType, text: contentType.includes('text/html') ? await response.text() : '', responseSize: response.size, responseTimeMs: response.responseTimeMs, tls: response.tls, redirects, headers: { cacheControl: response.headers.get('cache-control'), contentEncoding: response.headers.get('content-encoding'), contentLength: response.headers.get('content-length'), contentType } };
  }
  throw Object.assign(new Error('Too many redirects.'), { status: 422, code: 'redirect_loop' });
}

export function normalizeCrawlUrl(input) {
  const url = input instanceof URL ? new URL(input.toString()) : new URL(String(input));
  url.hash = '';
  const removable = [];
  for (const [key] of url.searchParams) if (/^(utm_[^=]+|fbclid|gclid|dclid|msclkid)$/i.test(key)) removable.push(key);
  for (const key of removable) url.searchParams.delete(key);
  const params = [...url.searchParams.entries()].sort(([a, av], [b, bv]) => a.localeCompare(b) || av.localeCompare(bv));
  url.search = new URLSearchParams(params).toString();
  if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, '');
  return url.toString();
}

export const extractSameOriginLinks = (html, base) => [...new Set([...String(html || '').matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["']/gi)].flatMap((match) => {
  try {
    const url = new URL(match[1], base);
    if (!['http:', 'https:'].includes(url.protocol) || url.protocol !== base.protocol || url.hostname.toLowerCase() !== base.hostname.toLowerCase() || !sameBoundary(url, base)) return [];
    return [normalizeCrawlUrl(url)];
  } catch { return []; }
}))];

async function checkExternalLinks(pages, maxExternalLinks, boundary, deadline, signal) {
  const requestedLimit = Number(maxExternalLinks);
  const externalLimit = Number.isFinite(requestedLimit) ? Math.max(0, Math.min(requestedLimit, 100)) : 20;
  const candidates = [...new Set(pages.flatMap((item) => extractAllLinks(item.text, item.url)).filter((url) => url.protocol && ['http:', 'https:'].includes(url.protocol) && url.hostname.toLowerCase() !== boundary.hostname.toLowerCase()).map((url) => normalizeCrawlUrl(url)))].slice(0, externalLimit);
  const results = [];
  for (const value of candidates) {
    throwIfAborted(signal);
    if (Date.now() >= deadline) break;
    try {
      const url = new URL(value);
      const response = await publicRequest(url, { timeoutMs: 4_000, maxBytes: 64_000, signal });
      results.push({ url: value, status: response.status, responseTimeMs: response.responseTimeMs });
    } catch (error) {
      results.push({ url: value, status: null, error: String(error?.message || 'external link request failed').slice(0, 240) });
    }
  }
  return results;
}

function extractAllLinks(html, base) {
  return [...String(html || '').matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["']/gi)].flatMap((match) => {
    try { return [new URL(match[1], base)]; } catch { return []; }
  });
}

export function applyRenderedPage(result, rendered) {
  const validation = rendered?.status === 'RENDERED' ? validateRenderedHtml(rendered.html) : null;
  if (validation?.valid) {
    return {
      ...result,
      initialHtml: result.text,
      text: rendered.html,
      renderStatus: 'RENDERED',
      renderedUrl: rendered.url || result.url.toString(),
      renderTimeMs: rendered.renderTimeMs ?? null,
      renderedExtraction: rendered.extraction || { visibleWords: validation.evidence.visibleWords, headings: validation.evidence.headings },
    };
  }
  if (rendered?.status === 'RENDERED') return {
    ...result,
    renderStatus: 'FAILED',
    renderError: validation?.reason || rendered.reason || 'rendered_document_has_no_extractable_content',
    renderErrorCategory: rendered.errorCategory || 'rendered_content_empty',
  };
  return {
    ...result,
    renderStatus: rendered?.status || 'NOT_REQUESTED',
    renderError: rendered?.reason || null,
    renderErrorCategory: rendered?.errorCategory || null,
    renderDiagnostics: rendered?.diagnostics || null,
  };
}

export async function crawlPublicSite(input, { maxPages = 20, maxDepth = 2, maxDurationMs = 60_000, maxExternalLinks = 20, renderer, onProgress, signal } = {}) {
  const started = Date.now();
  const deadline = started + Math.min(Math.max(Number(maxDurationMs) || 60_000, 5_000), 120_000);
  throwIfAborted(signal);
  const start = await safePublicUrl(input, { signal });
  const robots = await readRobots(start.origin, signal);
  const sitemap = await discoverSitemap(start.origin, robots.rules, signal);
  let httpsStatus = start.protocol === 'https:' ? 'AVAILABLE' : 'UNAVAILABLE';
  let httpsError;
  if (start.protocol === 'http:') {
    try {
      const secure = new URL(start.toString());
      secure.protocol = 'https:';
      const response = await publicRequest(secure, { timeoutMs: 8_000, maxBytes: 100_000, signal });
      httpsStatus = response.status >= 200 && response.status < 400 ? 'AVAILABLE' : 'UNAVAILABLE';
      if (httpsStatus === 'UNAVAILABLE') httpsError = `HTTPS returned HTTP ${response.status}.`;
    } catch (error) { httpsStatus = 'UNAVAILABLE'; httpsError = error.message; }
  }
  const pageLimit = Math.min(Math.max(Number(maxPages) || 20, 1), 50);
  const depthLimit = Math.min(Math.max(Number(maxDepth) || 2, 0), 4);
  const queue = [{ url: normalizeCrawlUrl(start), depth: 0 }, ...sitemap.urls.map((url) => ({ url: normalizeCrawlUrl(url), depth: 1 }))];
  const visited = new Set();
  const pages = [];
  const brokenLinks = [];
  while (queue.length && pages.length < pageLimit) {
    throwIfAborted(signal);
    if (Date.now() >= deadline) throw Object.assign(new Error('The SEO audit exceeded its time limit.'), { status: 504 });
    const item = queue.shift();
    if (item.depth > depthLimit || visited.has(item.url)) continue;
    visited.add(item.url);
    let result;
    try {
      result = await page(item.url, start, robots.rules, signal);
    } catch (error) {
      if (!pages.length && item.depth === 0) throw error;
      result = { url: new URL(item.url), status: error?.code === 'redirect_loop' ? 508 : 0, contentType: 'text/html', text: '', responseSize: 0, responseTimeMs: null, redirects: [], crawlError: error?.code || 'page_request_failed', error: String(error?.message || 'page request failed').slice(0, 240) };
    }
    if (result.contentType.includes('text/html') && typeof renderer === 'function') {
      try {
        const rendered = await renderer({ url: result.url, boundary: start, html: result.text, deadline, signal });
        result = applyRenderedPage(result, rendered);
      } catch (error) {
        result.renderStatus = 'FAILED';
        result.renderError = String(error?.message || 'browser rendering failed').replace(/https?:\/\/[^\s]+/gi, '[endpoint]').replace(/bearer\s+[^\s]+/gi, 'Bearer [redacted]').slice(0, 240);
        result.renderErrorCategory = 'renderer_exception';
        console.error('SEO browser renderer exception', { category: 'renderer_exception', url: `${result.url.origin}${result.url.pathname}`, errorName: error?.name, errorCode: error?.code, errorMessage: result.renderError });
      }
    } else result.renderStatus = 'NOT_REQUESTED';
    pages.push({ ...result, depth: item.depth });
    await onProgress?.({ pagesCrawled: pages.length, pagesDiscovered: queue.length + pages.length, currentUrl: result.url.toString(), renderStatus: result.renderStatus });
    if (result.status < 200 || result.status >= 400 || !result.contentType.includes('text/html') || item.depth >= depthLimit) continue;
    for (const url of extractSameOriginLinks(result.text, result.url)) if (!visited.has(url) && !queue.some((queued) => queued.url === url)) queue.push({ url, depth: item.depth + 1 });
  }
  for (const item of pages) if (item.status < 200 || item.status >= 400) brokenLinks.push({ url: item.url.toString(), status: item.status, redirects: item.redirects || [] });
  const externalLinks = await checkExternalLinks(pages.filter((item) => item.contentType.includes('text/html')), maxExternalLinks, start, deadline, signal);
  const externalLimit = Number.isFinite(Number(maxExternalLinks)) ? Math.max(0, Math.min(Number(maxExternalLinks), 100)) : 20;
  return { startUrl: start.toString(), robotsChecked: robots.status !== 'UNAVAILABLE', robotsStatus: robots.status, robotsError: robots.error, sitemapStatus: sitemap.status, sitemapError: sitemap.error, sitemapUrlsDiscovered: sitemap.urls.length, httpsStatus, httpsError, pages, brokenLinks, externalLinks, brokenExternalLinks: externalLinks.filter((item) => item.status === null || item.status >= 400), limits: { maxPages: pageLimit, maxDepth: depthLimit, maxDurationMs: Math.min(Number(maxDurationMs) || 60_000, 120_000), maxExternalLinks: externalLimit, concurrency: 1 }, completedInMs: Date.now() - started };
}
