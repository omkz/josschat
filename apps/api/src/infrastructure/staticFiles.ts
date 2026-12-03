/**
 * Static frontend serving with SPA navigation fallback (render-blueprint R4.3-R4.8).
 * Provider-neutral: the Node entry point passes the directory from the environment.
 */
import { createReadStream, realpathSync, statSync } from 'node:fs';
import { extname, sep } from 'node:path';
import { Readable } from 'node:stream';
import type { MiddlewareHandler } from 'hono';

type Lookup = { readonly kind: 'file'; readonly path: string } | { readonly kind: 'missing' } | { readonly kind: 'unsafe' };

const ENCODED_FORBIDDEN = /%(2e|2f|5c|00)/i;

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.task': 'application/octet-stream',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

/** Splits a raw URL path into decoded segments, or returns null when the path is unsafe. */
function safeSegments(urlPath: string): string[] | null {
  if (urlPath.includes('\0') || urlPath.includes('\\') || ENCODED_FORBIDDEN.test(urlPath)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  const segments = decoded.split('/').filter((segment) => segment !== '');
  if (segments.some((segment) => segment.startsWith('.'))) return null;
  return segments;
}

function lookup(root: string, urlPath: string): Lookup {
  const segments = safeSegments(urlPath);
  if (segments === null) return { kind: 'unsafe' };
  let realRoot: string;
  let real: string;
  try {
    realRoot = realpathSync(root);
    real = realpathSync([realRoot, ...segments].join(sep));
  } catch {
    return { kind: 'missing' };
  }
  if (real !== realRoot && !real.startsWith(realRoot + sep)) return { kind: 'unsafe' };
  try {
    return statSync(real).isFile() ? { kind: 'file', path: real } : { kind: 'missing' };
  } catch {
    return { kind: 'missing' };
  }
}

/**
 * Returns the absolute real path of a regular file inside the real root, or
 * null for a missing file, a directory or any unsafe path.
 */
export function resolveStaticPath(root: string, urlPath: string): string | null {
  const result = lookup(root, urlPath);
  return result.kind === 'file' ? result.path : null;
}

/** True when the final segment has an extension or the path is under `/assets/` or `/models/`. */
export function isAssetPath(urlPath: string): boolean {
  if (urlPath.startsWith('/assets/') || urlPath.startsWith('/models/')) return true;
  const last = urlPath.split('/').pop() ?? '';
  return last.includes('.');
}

function isReservedPath(path: string): boolean {
  return path === '/api' || path.startsWith('/api/') || path === '/ws' || path.startsWith('/ws/');
}

function fileResponse(path: string, head: boolean, cacheControl?: string): Response {
  const headers = new Headers({
    'content-type': CONTENT_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream',
    'content-length': String(statSync(path).size),
    'x-content-type-options': 'nosniff',
  });
  if (cacheControl !== undefined) headers.set('cache-control', cacheControl);
  if (head) return new Response(null, { status: 200, headers });
  const body = Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>;
  return new Response(body, { status: 200, headers });
}

const NOT_FOUND = (): Response => new Response(JSON.stringify({ error: 'not-found' }), {
  status: 404,
  headers: { 'content-type': 'application/json; charset=utf-8' },
});

export function serveStatic(root: string): MiddlewareHandler {
  return async (c, next) => {
    const method = c.req.method;
    const path = c.req.path;
    if ((method !== 'GET' && method !== 'HEAD') || isReservedPath(path)) return next();
    const head = method === 'HEAD';

    const found = lookup(root, path);
    if (found.kind === 'unsafe') return NOT_FOUND();
    if (found.kind === 'file') return fileResponse(found.path, head);
    if (isAssetPath(path)) return NOT_FOUND();
    if (!(c.req.header('accept') ?? '').includes('text/html')) return NOT_FOUND();

    const index = lookup(root, '/index.html');
    if (index.kind !== 'file') return NOT_FOUND();
    return fileResponse(index.path, head, 'no-cache');
  };
}
