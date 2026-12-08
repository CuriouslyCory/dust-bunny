export type Route =
  | 'bypass'
  | 'navigate'
  | 'revalidate'
  | 'precache'
  | 'font';

export const PRECACHE_PREFIX = 'dust-bunny-precache-';
export const FONT_CACHE = 'dust-bunny-fonts';

const FONT_HOSTS = new Set(['fonts.googleapis.com', 'fonts.gstatic.com']);

const ROOT_FILES = new Set([
  'index.html',
  'manifest.webmanifest',
  'favicon.svg',
  'favicon.ico',
  'apple-touch-icon.png',
  'icon-192.png',
  'icon-512.png',
  'privacy.html',
  'terms.html',
]);

const PAGE_REWRITES: Record<string, string> = { '/privacy': '/privacy.html', '/terms': '/terms.html' };

export function isPrecached(file: string, modelFiles: ReadonlySet<string>): boolean {
  if (ROOT_FILES.has(file)) return true;
  if (file.startsWith('assets/')) return !file.endsWith('.map');
  if (file === 'models/manifest.json') return true;
  if (file.startsWith('models/')) return modelFiles.has(file.slice('models/'.length));
  return false;
}

export function manifestModelFiles(manifest: Record<string, unknown>): Set<string> {
  const files = new Set<string>();
  for (const [id, spec] of Object.entries(manifest)) {
    if (id.startsWith('$')) continue;
    const file = typeof spec === 'string' ? spec : (spec as { file?: unknown } | null)?.file;
    if (typeof file === 'string') files.add(file);
  }
  return files;
}

export function precacheUrls(files: readonly string[], modelFiles: ReadonlySet<string>): string[] {
  return files.filter((f) => isPrecached(f, modelFiles)).map((f) => `/${f}`).sort();
}

export function isApiPath(path: string): boolean {
  return path === '/api' || path.startsWith('/api/');
}

export function isDebugUrl(url: URL): boolean {
  return url.searchParams.has('debug');
}

export function routeFor(method: string, url: URL, origin: string, navigate: boolean): Route {
  if (method !== 'GET') return 'bypass';
  if (url.origin !== origin) return FONT_HOSTS.has(url.hostname) && url.protocol === 'https:' ? 'font' : 'bypass';
  const path = url.pathname;
  if (isApiPath(path) || path === '/sw.js') return 'bypass';
  if (navigate) return isDebugUrl(url) ? 'bypass' : 'navigate';
  if (path.startsWith('/models/')) return 'revalidate';
  return 'precache';
}

export function fallbackPage(path: string): string {
  const rewritten = PAGE_REWRITES[path] ?? path;
  return ROOT_FILES.has(rewritten.slice(1)) && rewritten.endsWith('.html') ? rewritten : '/index.html';
}

export function installCacheMode(url: string): RequestCache {
  return url.startsWith('/assets/') ? 'default' : 'no-cache';
}
