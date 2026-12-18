import { parse } from 'tldts';

const suffixOptions = { allowPrivateDomains: true, extractHostname: false };
const bareHost = /^(?:localhost|(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]+|\[[a-f0-9:]+\])(?::\d+)?$/iu;

export function getRegistrableDomain(hostname) {
  const info = parse(hostname, suffixOptions);
  return info.domain || (info.isIp || hostname === 'localhost' ? hostname : '');
}

// Only stored entries may omit the scheme. Check the authority before URL can
// repair malformed schemes, backslashes, empty ports or embedded credentials.
export function parseMatchUrl(rawUrl, { allowBareDomain = false } = {}) {
  if (typeof rawUrl !== 'string') return null;
  const value = rawUrl.trim();
  if (!value || /[\\\x00-\x1f\x7f]/.test(value)) return null;
  const scheme = value.match(/^https?:\/\//i)?.[0];
  const rest = scheme ? value.slice(scheme.length) : value.replace(/^\/\//, '');
  const authority = rest.split(/[/?#]/, 1)[0];
  if (!authority || authority.includes('@') || authority.endsWith(':')) return null;
  if (!scheme && (!allowBareDomain || !bareHost.test(authority))) return null;

  try {
    const url = new URL(scheme ? value : 'https://' + rest);
    const { hostname } = url;
    const info = parse(hostname, suffixOptions);
    if (!info.hostname || hostname.length > 253) return null;
    if (!info.isIp && hostname.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
      return null;
    }
    if (!info.domain && !info.isIp && (info.isIcann || info.isPrivate)) return null;
    // Reject ambiguous shortened, octal and hexadecimal IPv4 spellings.
    if (info.isIp && !hostname.startsWith('[') && authority.split(':')[0] !== hostname) return null;
    return url;
  } catch {
    return null;
  }
}

function matchOrigin(page, item) {
  const websites = Array.isArray(item?.websites) ? item.websites : [];
  for (const raw of [item?.url, ...websites]) {
    const saved = parseMatchUrl(raw, { allowBareDomain: true });
    if (saved?.origin === page.origin) {
      return { matched: true, matchType: 'exact', matchedHost: page.hostname };
    }
  }
  return null;
}

export function matchPageUrl(pageUrl, item) {
  const page = parseMatchUrl(pageUrl);
  return page && matchOrigin(page, item);
}

export function findMatchingItems(pageUrl, items) {
  const page = parseMatchUrl(pageUrl);
  if (!page || !Array.isArray(items)) return [];
  const results = [];
  for (const item of items) {
    if (!item || item.trashed || item.passkeyOnly || (item.type && item.type !== 'password')) continue;
    const match = matchOrigin(page, item);
    if (match) results.push({ item, match });
  }
  results.sort((a, b) => (
    Number(Boolean(b.item.favorite)) - Number(Boolean(a.item.favorite)) ||
    String(a.item.title || '').localeCompare(String(b.item.title || ''))
  ));
  return results;
}
