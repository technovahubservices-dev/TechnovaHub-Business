import dns from 'node:dns/promises';
import net from 'node:net';
import https from 'node:https';

const USER_AGENT = 'TechnovaHub-SEO-Audit/1.0';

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
  return [...head, ...Array(missing).fill(0), ...tail]
    .reduce((total, part) => (total << 16n) | BigInt(part), 0n);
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
    (first === 203 && second === 0 && third === 113) ||
    first >= 240;
}

function ipv6Reserved(value) {
  if (value === null || value === 0n || value === 1n) return true;
  if ((value >> 32n) === 0xffffn) return ipv4Reserved(Number(value & 0xffffffffn));
  if ((value >> 32n) === 0n) return true;
  if ((value >> 121n) === 0x7en) return true; // fc00::/7, unique-local
  if ((value >> 118n) === 0x3fan) return true; // fe80::/10, link-local
  if ((value >> 118n) === 0x3fbn) return true; // fec0::/10, site-local
  if ((value >> 120n) === 0xffn) return true; // ff00::/8, multicast
  if ((value >> 96n) === 0x20010db8n) return true; // 2001:db8::/32, documentation
  if ((value >> 100n) === 0x2001001n || (value >> 100n) === 0x2001002n) return true; // ORCHID
  if ((value >> 64n) === 0x0100000000000000n) return true; // 100::/64, discard-only
  if ((value >> 108n) === 0x3fff0n) return true; // 3fff::/20, documentation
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

async function resolvePublicAddresses(url) {
  const hostname = hostValue(url.hostname);
  if (privateHost(hostname)) throw Object.assign(new Error('The website resolves to a non-public network.'), { status: 400 });
  let records;
  try {
    records = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw Object.assign(new Error('The website hostname could not be resolved.'), { status: 400 });
  }
  const addresses = records.map((record) => record.address).filter(Boolean);
  if (!addresses.length || addresses.some((address) => !isPublicAddress(address))) {
    throw Object.assign(new Error('The website resolves to a non-public network.'), { status: 400 });
  }
  return addresses;
}

export async function safePublicUrl(input) {
  if (typeof input !== 'string') throw Object.assign(new Error('Use a valid HTTPS website URL.'), { status: 400 });
  let url;
  try { url = new URL(input); } catch { throw Object.assign(new Error('Use a valid HTTPS website URL.'), { status: 400 }); }
  if (url.protocol !== 'https:' || url.username || url.password || privateHost(url.hostname)) {
    throw Object.assign(new Error('Only public HTTPS websites are allowed.'), { status: 400 });
  }
  await resolvePublicAddresses(url);
  url.hash = '';
  return url;
}

export async function publicRequest(url, { timeoutMs, maxBytes } = {}) {
  // Resolve, validate, and pin the exact address used by the HTTPS request.
  // The request never asks the HTTPS client to resolve the hostname again.
  const [destination] = await resolvePublicAddresses(url);
  return new Promise((resolve, reject) => {
    const request = https.request({
      hostname: destination,
      port: url.port || 443,
      path: `${url.pathname || '/'}${url.search}`,
      servername: hostValue(url.hostname),
      headers: { host: url.host, 'user-agent': USER_AGENT },
      timeout: timeoutMs,
    }, (response) => {
      const chunks = [];
      let total = 0;
      response.on('data', (chunk) => {
        total += chunk.length;
        if (total <= maxBytes) chunks.push(chunk);
        else response.destroy(Object.assign(new Error('The response is too large to audit.'), { status: 422 }));
      });
      response.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const headers = { get: (name) => response.headers[String(name).toLowerCase()] || null };
        resolve({ status: response.statusCode || 0, headers, ok: (response.statusCode || 0) >= 200 && (response.statusCode || 0) < 300, text: async () => body });
      });
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(Object.assign(new Error('The website request timed out.'), { status: 504 })));
    request.on('error', reject);
    request.end();
  });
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

async function readRobots(origin) {
  let url = await safePublicUrl(`${origin}/robots.txt`);
  for (let i = 0; i < 2; i += 1) {
    const response = await publicRequest(url, { timeoutMs: 4000, maxBytes: 200_000 });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw Object.assign(new Error('robots.txt returned an invalid redirect.'), { status: 422 });
      const next = await safePublicUrl(new URL(location, url).toString());
      if (next.origin !== origin) throw Object.assign(new Error('robots.txt redirected to another domain.'), { status: 422 });
      url = next;
      continue;
    }
    if (response.status === 404) return { status: 'MISSING', rules: '' };
    if (!response.ok) throw Object.assign(new Error('robots.txt could not be verified.'), { status: 422 });
    return { status: 'CHECKED', rules: (await response.text()).slice(0, 200_000) };
  }
  throw Object.assign(new Error('Too many robots.txt redirects.'), { status: 422 });
}

async function discoverSitemap(origin, rules) {
  const candidates = [
    ...String(rules || '').split(/\r?\n/).map((line) => /^\s*sitemap\s*:\s*(\S+)/i.exec(line)?.[1]).filter(Boolean),
    `${origin}/sitemap.xml`,
  ];
  const queue = candidates.slice(0, 3);
  const seen = new Set();
  const urls = new Set();
  while (queue.length && seen.size < 10 && urls.size < 1000) {
    let url;
    try { url = await safePublicUrl(new URL(queue.shift(), `${origin}/`).toString()); } catch { continue; }
    if (url.origin !== origin || seen.has(url.toString())) continue;
    seen.add(url.toString());
    const response = await publicRequest(url, { timeoutMs: 4000, maxBytes: 2_000_000 });
    if (response.status === 404) continue;
    if (!response.ok || (response.headers.get('content-type') || '').includes('html')) continue;
    const xml = (await response.text()).slice(0, 2_000_000);
    const locations = [...xml.matchAll(/<loc[^>]*>\s*([^<]+?)\s*<\/loc>/gi)].map((match) => match[1].trim());
    if (/<sitemapindex\b/i.test(xml)) {
      for (const item of locations.slice(0, 10)) if (queue.length + seen.size < 10) queue.push(item);
      continue;
    }
    for (const item of locations) {
      try {
        const safe = await safePublicUrl(item);
        if (safe.origin === origin) urls.add(safe.toString());
      } catch { /* ignore unsafe sitemap entries */ }
      if (urls.size >= 1000) break;
    }
  }
  return [...urls];
}

async function page(input, origin, robots) {
  let current = await safePublicUrl(input);
  for (let i = 0; i < 4; i += 1) {
    if (current.origin !== origin || blockedByRobots(robots, current.pathname || '/')) throw Object.assign(new Error('The page is outside the approved crawl boundary.'), { status: 422 });
    const response = await publicRequest(current, { timeoutMs: 8000, maxBytes: 2_000_000 });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw Object.assign(new Error('The website returned an invalid redirect.'), { status: 422 });
      current = await safePublicUrl(new URL(location, current).toString());
      continue;
    }
    const contentType = response.headers.get('content-type') || '';
    const text = response.ok ? await response.text() : '';
    return { url: current, status: response.status, contentType, text };
  }
  throw Object.assign(new Error('Too many redirects.'), { status: 422 });
}

export const extractSameOriginLinks = (html, base) => [...new Set([...String(html || '').matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["']/gi)].flatMap((match) => {
  try {
    const url = new URL(match[1], base);
    if (url.origin !== base.origin || url.protocol !== 'https:') return [];
    url.hash = '';
    return [url.toString()];
  } catch { return []; }
}))];

export async function crawlPublicSite(input, { maxPages = 20, maxDepth = 2, maxDurationMs = 60_000 } = {}) {
  const started = Date.now();
  const deadline = started + Math.min(Math.max(Number(maxDurationMs) || 60_000, 5_000), 120_000);
  const start = await safePublicUrl(input);
  let robots;
  try { robots = await readRobots(start.origin); } catch (error) {
    if (error.status) throw error;
    throw Object.assign(new Error('robots.txt could not be verified.'), { status: 422 });
  }
  const pageLimit = Math.min(Math.max(Number(maxPages) || 20, 1), 50);
  const depthLimit = Math.min(Math.max(Number(maxDepth) || 2, 0), 4);
  const sitemapUrls = await discoverSitemap(start.origin, robots.rules).catch(() => []);
  const queue = [{ url: start.toString(), depth: 0 }, ...sitemapUrls.map((url) => ({ url, depth: 1 }))];
  const visited = new Set();
  const pages = [];
  const brokenLinks = [];
  while (queue.length && pages.length < pageLimit) {
    if (Date.now() >= deadline) throw Object.assign(new Error('The SEO audit exceeded its time limit.'), { status: 504 });
    const item = queue.shift();
    if (visited.has(item.url)) continue;
    visited.add(item.url);
    const result = await page(item.url, start.origin, robots.rules);
    pages.push({ ...result, depth: item.depth });
    if (result.status < 200 || result.status >= 400 || !result.contentType.includes('text/html') || item.depth >= depthLimit) continue;
    for (const url of extractSameOriginLinks(result.text, result.url)) if (!visited.has(url) && !queue.some((queued) => queued.url === url)) queue.push({ url, depth: item.depth + 1 });
  }
  for (const item of pages) if (item.status < 200 || item.status >= 400) brokenLinks.push({ url: item.url.toString(), status: item.status });
  return { startUrl: start.toString(), robotsChecked: true, robotsStatus: robots.status, sitemapStatus: sitemapUrls.length ? 'FOUND' : 'EMPTY_OR_UNAVAILABLE', sitemapUrlsDiscovered: sitemapUrls.length, pages, brokenLinks, limits: { maxPages: pageLimit, maxDepth: depthLimit, maxDurationMs: deadline - started } };
}
