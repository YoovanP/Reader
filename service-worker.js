const CACHE_NAME = 'readrot-v16';

const APP_SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icons/apple-touch-icon.png',
  './icons/readrot-192.png',
  './icons/readrot-512.png',
  './icons/readrot.svg',
  './src/main.js',
  './src/modes/bionic.js',
  './src/modes/rot.js',
  './src/modes/rsvp.js',
  './src/parser/epub.js',
  './src/parser/pdf.js',
  './src/parser/text.js',
  './src/sources/manager.js',
  './src/sources/providers.js',
  './src/ui/settings.js',
  './src/ui/overlay.js',
  './src/utils/html.js',
  './src/utils/library.js',
  './src/utils/storage.js',
];

const RUNTIME_ASSETS = [
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js',
  'https://cdn.jsdelivr.net/npm/epubjs@0.3.93/dist/epub.min.js',
];

const appShellUrls = new Set(APP_SHELL.map((path) => new URL(path, self.registration.scope).href));
const runtimeUrls = new Set(RUNTIME_ASSETS);
const indexRequest = new Request(new URL('./index.html', self.registration.scope));

async function fetchAndCache(cache, request) {
  const response = await fetch(request);
  if (response.ok || response.type === 'opaque') {
    await cache.put(request, response.clone());
  }
  return response;
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(APP_SHELL);

    // Parser libraries improve offline support, but a transient CDN outage must
    // not prevent a new service worker from installing.
    await Promise.allSettled(
      RUNTIME_ASSETS.map((url) => fetchAndCache(cache, new Request(url, { mode: 'cors' }))),
    );

    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') {
    return;
  }

  if (event.request.mode === 'navigate') {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      try {
        const response = await fetch(event.request);
        if (response.ok) {
          await cache.put(indexRequest, response.clone());
        }
        return response;
      } catch (_error) {
        return (await cache.match(indexRequest)) || Response.error();
      }
    })());
    return;
  }

  const requestUrl = new URL(event.request.url);
  const isAppShell = requestUrl.origin === self.location.origin && appShellUrls.has(requestUrl.href);
  const isRuntimeAsset = runtimeUrls.has(requestUrl.href);
  if (!isAppShell && !isRuntimeAsset) {
    return;
  }

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(event.request, { ignoreSearch: isAppShell });
    if (cached) {
      return cached;
    }

    try {
      return await fetchAndCache(cache, event.request);
    } catch (_error) {
      return Response.error();
    }
  })());
});
