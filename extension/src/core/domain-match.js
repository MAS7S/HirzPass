const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;

const TWO_PART_PUBLIC_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'net.uk',
  'com.sa', 'net.sa', 'org.sa', 'edu.sa', 'gov.sa',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp',
  'com.br', 'net.br', 'org.br', 'gov.br',
  'com.eg', 'edu.eg', 'gov.eg', 'net.eg',
  'com.ae', 'net.ae', 'org.ae', 'gov.ae',
  'co.in', 'net.in', 'org.in', 'gov.in',
  'com.tr', 'net.tr', 'org.tr', 'gov.tr',
  'com.cn', 'net.cn', 'org.cn', 'gov.cn',
  'co.nz', 'org.nz', 'govt.nz',
  'co.za', 'org.za', 'gov.za',
  'com.mx', 'com.ar', 'com.sg', 'com.my', 'com.hk', 'com.tw',
  'co.kr', 'or.kr', 'com.pk', 'com.qa', 'com.kw', 'com.bh', 'com.om', 'com.jo',
  'github.io', 'gitlab.io', 'pages.dev', 'workers.dev', 'vercel.app',
  'netlify.app', 'herokuapp.com', 'appspot.com', 'firebaseapp.com',
  'web.app', 'azurewebsites.net', 'cloudfront.net', 'blogspot.com',
  'fly.dev', 'onrender.com', 'railway.app', 'pythonanywhere.com',
]);

const THREE_PART_PUBLIC_SUFFIXES = new Set([
  's3.amazonaws.com',
  'compute.amazonaws.com',
  'execute-api.amazonaws.com',
]);

const BARE_DOMAIN_RE = /^(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]+(?::\d+)?(?:[/?#]|$)/iu;

function normalizeHostname(rawHost) {
  return String(rawHost || '').trim().replace(/\.+$/, '').toLowerCase();
}

export function isLoopbackHost(hostname) {
  const host = normalizeHostname(hostname);
  return host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

export function isIpHost(hostname) {
  const host = normalizeHostname(hostname);
  if (!host) return false;
  if (IPV4_RE.test(host)) return true;
  return host.startsWith('[') || host.includes(':');
}

export function isPublicSuffix(hostname) {
  const host = normalizeHostname(hostname);
  if (!host) return true;
  const parts = host.split('.');
  if (parts.length < 2) return false;
  if (parts.length === 2) {
    return TWO_PART_PUBLIC_SUFFIXES.has(`${parts[0]}.${parts[1]}`);
  }
  if (parts.length === 3) {
    return THREE_PART_PUBLIC_SUFFIXES.has(`${parts[0]}.${parts[1]}.${parts[2]}`);
  }
  return false;
}

/**
 * Extract the registrable domain (eTLD+1) using curated multi-part public suffixes
 * and shared PaaS domains to block subdomain phishing.
 */
export function getRegistrableDomain(hostname) {
  const host = normalizeHostname(hostname);
  if (!host) return '';
  if (isIpHost(host) || host === 'localhost' || !host.includes('.')) {
    return host;
  }
  const parts = host.split('.');
  if (parts.some(part => !part)) return '';

  if (parts.length >= 3) {
    const tail3 = `${parts[parts.length - 3]}.${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
    if (THREE_PART_PUBLIC_SUFFIXES.has(tail3)) {
      return parts.length === 3 ? host : parts.slice(-4).join('.');
    }
  }

  if (parts.length >= 2) {
    const tail2 = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
    if (TWO_PART_PUBLIC_SUFFIXES.has(tail2)) {
      return parts.length === 2 ? host : parts.slice(-3).join('.');
    }
  }

  return parts.slice(-2).join('.');
}

/**
 * Parse a URL strictly (or optionally allow bare domains when parsing saved vault entries).
 */
export function parseMatchUrl(rawUrl, { allowBareDomain = false } = {}) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let candidate = trimmed;
  if (allowBareDomain && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
    const stripped = candidate.startsWith('//') ? candidate.slice(2) : candidate;
    if (!BARE_DOMAIN_RE.test(stripped)) return null;
    candidate = `https://${stripped}`;
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (!parsed.origin || parsed.origin === 'null') return null;

  const hostname = normalizeHostname(parsed.hostname);
  if (!hostname) return null;

  const ip = isIpHost(hostname);
  const loopback = isLoopbackHost(hostname);
  const etld1 = getRegistrableDomain(hostname);
  if (!etld1) return null;

  return {
    origin: parsed.origin,
    protocol: parsed.protocol,
    hostname,
    port: parsed.port || '',
    etld1,
    isIp: ip,
    isLoopback: loopback,
    isSuffix: !ip && isPublicSuffix(hostname),
  };
}

function stripWww(hostname) {
  return hostname.startsWith('www.') && hostname.length > 4 ? hostname.slice(4) : hostname;
}

/**
 * Match a page URL against a vault item's primary URL and secondary websites.
 * Enforces HTTPS downgrade protection and rejects public-suffix / cross-tenant matches.
 */
export function matchPageUrl(pageUrl, item) {
  const page = parseMatchUrl(pageUrl, { allowBareDomain: false });
  if (!page || page.isSuffix) return null;

  const candidates = [];
  if (typeof item?.url === 'string' && item.url.trim()) {
    candidates.push(item.url.trim());
  }
  if (Array.isArray(item?.websites)) {
    for (const site of item.websites) {
      if (typeof site === 'string' && site.trim()) {
        candidates.push(site.trim());
      }
    }
  }

  let best = null;
  for (const raw of candidates) {
    const saved = parseMatchUrl(raw, { allowBareDomain: true });
    if (!saved || saved.isSuffix) continue;

    // Prevent credential leakage over insecure HTTP for HTTPS-saved entries (except loopback).
    if (saved.protocol === 'https:' && page.protocol === 'http:' && !page.isLoopback) {
      continue;
    }

    let matchType = null;
    let score = 0;

    if (page.hostname === saved.hostname) {
      matchType = 'exact';
      score = page.port === saved.port ? 4 : 3;
    } else if (!page.isIp && !saved.isIp && stripWww(page.hostname) === stripWww(saved.hostname)) {
      matchType = 'www';
      score = 2;
    } else if (
      !page.isIp &&
      !saved.isIp &&
      !page.isLoopback &&
      !saved.isLoopback &&
      page.etld1 &&
      page.etld1 === saved.etld1
    ) {
      matchType = 'registrable';
      score = 1;
    }

    if (matchType && (!best || score > best.score)) {
      best = {
        matched: true,
        matchType,
        score,
        matchedHost: saved.hostname,
      };
    }
  }

  return best;
}

/**
 * Return matching active password items sorted by match precision, favorite, and title.
 */
export function findMatchingItems(pageUrl, items) {
  if (!Array.isArray(items) || !items.length) return [];
  const results = [];
  for (const item of items) {
    if (!item || item.trashed) continue;
    const match = matchPageUrl(pageUrl, item);
    if (match) {
      results.push({ item, match });
    }
  }
  results.sort((a, b) => (
    b.match.score - a.match.score ||
    Number(Boolean(b.item.favorite)) - Number(Boolean(a.item.favorite)) ||
    String(a.item.title || '').localeCompare(String(b.item.title || ''))
  ));
  return results;
}
