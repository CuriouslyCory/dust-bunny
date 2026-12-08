import { FONT_CACHE, PRECACHE_PREFIX, fallbackPage, installCacheMode, isDebugUrl, routeFor } from './rules';

declare const __SW_PRECACHE__: string[];
declare const __SW_VERSION__: string;

interface ExtendableEvent extends Event {
  waitUntil(promise: Promise<unknown>): void;
}
interface FetchEvent extends ExtendableEvent {
  readonly request: Request;
  readonly clientId: string;
  respondWith(response: Response | Promise<Response>): void;
}
interface WorkerScope {
  readonly location: Location;
  readonly clients: { claim(): Promise<void>; get(id: string): Promise<{ readonly url: string } | undefined> };
  skipWaiting(): Promise<void>;
  addEventListener(type: 'install' | 'activate', listener: (e: ExtendableEvent) => void): void;
  addEventListener(type: 'fetch', listener: (e: FetchEvent) => void): void;
}

const sw = self as unknown as WorkerScope;
const CACHE = `${PRECACHE_PREFIX}${__SW_VERSION__}`;

sw.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await cache.addAll(__SW_PRECACHE__.map((url) => new Request(url, { cache: installCacheMode(url) })));
      await sw.skipWaiting();
    })(),
  );
});

sw.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(names.filter((n) => n.startsWith(PRECACHE_PREFIX) && n !== CACHE).map((n) => caches.delete(n)));
      await sw.clients.claim();
    })(),
  );
});

sw.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  const route = routeFor(request.method, url, sw.location.origin, request.mode === 'navigate');
  if (route === 'bypass') return;
  event.respondWith(
    (async () => {
      if (await fromDebugPage(event.clientId)) return fetch(request);
      return respond(route, request, url);
    })(),
  );
});

async function fromDebugPage(clientId: string): Promise<boolean> {
  if (!clientId) return false;
  const client = await sw.clients.get(clientId);
  return !!client && isDebugUrl(new URL(client.url));
}

async function respond(route: Exclude<ReturnType<typeof routeFor>, 'bypass'>, request: Request, url: URL): Promise<Response> {
  switch (route) {
    case 'navigate':
      return networkFirst(request, fallbackPage(url.pathname));
    case 'revalidate':
      return networkFirst(request, url.pathname);
    case 'precache':
      return (await precached(url.pathname)) ?? fetch(request);
    case 'font':
      return font(request);
  }
}

async function precached(path: string): Promise<Response | undefined> {
  const cache = await caches.open(CACHE);
  return cache.match(path);
}

async function networkFirst(request: Request, fallback: string): Promise<Response> {
  try {
    return await fetch(request);
  } catch (err) {
    const cached = await precached(fallback);
    if (cached) return cached;
    throw err;
  }
}

async function font(request: Request): Promise<Response> {
  const cache = await caches.open(FONT_CACHE);
  try {
    const response = await fetch(request);
    if (response.ok || response.type === 'opaque') await cache.put(request, response.clone());
    return response;
  } catch (err) {
    const cached = await cache.match(request);
    if (cached) return cached;
    throw err;
  }
}
