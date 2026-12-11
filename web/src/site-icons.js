export const SITE_ICON_PROVIDER = 'https://icons.duckduckgo.com/ip3/';

export function safeWebsite(value) {
  const address = value?.trim();
  if (!address) return;
  const hostAndPath = address.startsWith('//') ? address.slice(2) : address;
  const bareDomain = /^(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]+(?::\d+)?(?:[/?#]|$)/iu;
  try {
    const url = new URL(bareDomain.test(hostAndPath) ? 'https://' + hostAndPath : address);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url;
  } catch { /* An item may contain a label instead of a URL. */ }
}

export function androidIconPackage(value) {
  // Imported credentials can have a signing-certificate hash before the package name.
  return /^android:\/\/(?:[\w+=/-]+@)?([a-z][\w]*(?:\.[a-z][\w]*)*)(?:[/?#]|$)/i.exec(value?.trim())?.[1];
}

export function providerSiteIcon(site) {
  return SITE_ICON_PROVIDER + encodeURIComponent(site.hostname) + '.ico';
}
