const scope = new URL(self.registration.scope);
const appUrl = path => new URL(path, scope).href;
const prefix = 'eg-gallery:' + scope.href + ':';
const shell = prefix + 'shell-v1';
const gallery = prefix + 'gallery';
const photoCache = prefix + 'photos';
const shellFiles = ['index.html', 'manifest.webmanifest', 'app-icon.png', 'app-icon-192.png', 'app-icon-512.png'];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(shell);
    await cache.addAll(shellFiles.map(path => new Request(appUrl(path), { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names
      .filter(name => name.startsWith(prefix + 'shell-') && name !== shell)
      .map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

async function remember(cacheName, key, response) {
  const cache = await caches.open(cacheName);
  await cache.put(key, response);
  if (cacheName === photoCache) {
    const entries = await cache.keys();
    await Promise.all(entries.slice(0, Math.max(0, entries.length - 30)).map(entry => cache.delete(entry)));
  }
}

function networkFirst(event, cacheName, key) {
  const request = event.request;
  const network = fetch(request).then(response => ({
    response,
    copy: response.ok && response.status !== 206 ? response.clone() : null,
  }));
  event.respondWith(network.then(
    ({ response }) => response,
    async () => (await caches.open(cacheName)).match(key).then(response => response ?? Response.error())
  ));
  event.waitUntil(network.then(
    ({ copy }) => copy ? remember(cacheName, key, copy) : undefined
  ).catch(() => {}));
}

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;
  if (request.headers.has('Range')) return;

  const path = url.pathname.slice(scope.pathname.length);
  if (request.mode === 'navigate' && ['', 'index.html', 'gallery.html'].includes(path)) {
    networkFirst(event, shell, appUrl('index.html'));
  } else if (path === 'gallery.json' || path === 'api/gallery') {
    networkFirst(event, gallery, appUrl(path));
  } else if (path.startsWith('images/') || path === 'photo') {
    networkFirst(event, photoCache, request);
  } else if (shellFiles.includes(path)) {
    networkFirst(event, shell, appUrl(path));
  }
});
