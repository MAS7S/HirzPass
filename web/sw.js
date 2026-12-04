const CACHE = '__CACHE__';
const SHELL = '__SHELL__';
const ASSETS = __PRECACHE__;
const scope = new URL(self.registration.scope);

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(ASSETS.map(path => new Request(new URL(path, scope), { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const previous = (await caches.keys()).filter(name => name.startsWith('hirz-shell-') && name !== CACHE);
    // Keep one previous shell for assets still needed by tabs that have not reloaded.
    await Promise.all(previous.slice(0, -1).map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

async function navigate(request, fallback) {
  let response;
  try {
    response = await fetch(request, { cache: 'reload', signal: AbortSignal.timeout(4000) });
    if (response.ok) return response;
  } catch {
    // The installed shell remains usable when the network is unavailable.
  }
  const cache = await caches.open(CACHE);
  return await cache.match(new URL(fallback, scope)) ?? response ?? Response.error();
}

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;
  const relative = url.pathname.slice(scope.pathname.length);
  if (event.request.mode === 'navigate') {
    if (relative === '' || relative === 'index.html' || relative === 'open') {
      event.respondWith(navigate(event.request, SHELL));
    } else if (relative === 'auth.html') {
      event.respondWith(navigate(event.request, relative));
    }
    return;
  }
  if (!ASSETS.includes(relative) && !/^assets\/[a-f0-9]+\//.test(relative)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const asset = new URL(relative, scope);
    return await cache.match(asset) ?? await caches.match(asset) ?? fetch(event.request);
  })());
});
