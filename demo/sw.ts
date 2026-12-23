/// <reference lib="webworker" />
/**
 * Service Worker of the demo: after one visit, the page and the ONNX runtime load without a
 * network. Model weights are not its business, they are in OPFS or the Cache API already.
 *
 * Built to `dist/sw.js`. The build fills in the two constants, see `vite.config.ts`.
 */
export {}; // Makes this file a module for TypeScript. The build removes it.

const scope = self as unknown as ServiceWorkerGlobalScope;

declare const __OFFLINE_FILES__: string[];
declare const __OFFLINE_VERSION__: string;

const PREFIX = 'web-slm-demo-';
const CACHE_NAME = PREFIX + __OFFLINE_VERSION__;
/** The page is stored under its directory, since some hosts redirect `index.html` to it. */
const PAGE = new URL('./', scope.location.href).href;

const store = async (): Promise<void> => {
  const cache = await caches.open(CACHE_NAME);
  // `reload` keeps an old copy in the HTTP cache from ending up under the new version.
  await cache.addAll(
    __OFFLINE_FILES__.map((file) => new Request(new URL(file, PAGE), { cache: 'reload' })),
  );
};

const removeOldVersions = async (): Promise<void> => {
  for (const name of await caches.keys()) {
    if (name.startsWith(PREFIX) && name !== CACHE_NAME) await caches.delete(name);
  }
};

/** Files in `assets/` have a hash in their name, so a stored copy is never outdated. */
async function fromCacheFirst(request: Request): Promise<Response> {
  const cache = await caches.open(CACHE_NAME);
  const stored = await cache.match(request, { ignoreVary: true });
  if (stored) return stored;
  const response = await fetch(request);
  // A partial response cannot be stored, and a failure to store is no reason to fail.
  if (response.status === 200) await cache.put(request, response.clone()).catch(() => {});
  return response;
}

async function fromNetworkFirst(request: Request): Promise<Response> {
  try {
    return await fetch(request);
  } catch (error) {
    const cache = await caches.open(CACHE_NAME);
    const { origin, pathname } = new URL(request.url);
    const isPage = request.mode === 'navigate' && [PAGE, `${PAGE}index.html`].includes(origin + pathname);
    const stored = await cache.match(isPage ? PAGE : request, { ignoreVary: true });
    if (stored) return stored;
    throw error;
  }
}

// No `skipWaiting`: a page that is open keeps the version whose files it may still load.
scope.addEventListener('install', (event) => event.waitUntil(store()));
scope.addEventListener('activate', (event) =>
  // Claiming lets the very first visit store what it loads, too.
  event.waitUntil(removeOldVersions().then(() => scope.clients.claim())),
);
scope.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || !request.url.startsWith(PAGE)) return;
  const isHashed = request.url.startsWith(`${PAGE}assets/`);
  event.respondWith(isHashed ? fromCacheFirst(request) : fromNetworkFirst(request));
});
