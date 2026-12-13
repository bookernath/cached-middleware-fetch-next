import { getCache, waitUntil } from '@vercel/functions';
import type { CachedFetchOptions, CacheEntry } from './types';

// Re-export types for convenience
export type { CachedFetchOptions, CacheEntry } from './types';

/**
 * Lazily resolved `after()` from next/server.
 *
 * `after()` is Next's first-party way to run work once the response has been
 * sent and is supported in proxy.ts (Next >= 15.1). It is resolved dynamically
 * so this package keeps working on older Next versions and outside of a
 * Next.js request scope, where we fall back to Vercel's `waitUntil()`.
 */
type AfterFn = (task: (() => Promise<unknown>) | Promise<unknown>) => void;
let afterFnPromise: Promise<AfterFn | undefined> | undefined;
function resolveAfter(): Promise<AfterFn | undefined> {
  if (!afterFnPromise) {
    afterFnPromise = import('next/server')
      .then((mod: any) => (typeof mod?.after === 'function' ? (mod.after as AfterFn) : undefined))
      .catch(() => undefined);
  }
  return afterFnPromise;
}
// Warm the lookup at module load so the first STALE response does not wait on it
void resolveAfter();

/**
 * Human-readable name for a Runtime Cache entry (shown in Vercel observability).
 * The query string and fragment are stripped so API keys or signed tokens in
 * the URL never appear in plaintext in the dashboard.
 */
function cacheEntryName(method: string, url: string): string {
  try {
    const u = new URL(url);
    return `${method} ${u.origin}${u.pathname}`;
  } catch {
    return `${method} ${url.split(/[?#]/)[0]}`;
  }
}

/**
 * Options for Runtime Cache set(): omit `tags` entirely when none were given
 */
function cacheSetOptions(entry: CacheEntry, ttl: number, method: string, url: string) {
  return {
    ttl,
    name: cacheEntryName(method, url),
    ...(entry.tags && entry.tags.length > 0 ? { tags: entry.tags } : {}),
  };
}

/**
 * Schedule a background task without blocking the response.
 *
 * Preference order:
 * 1. `after()` from next/server (first-party, supported in proxy.ts)
 * 2. `waitUntil()` from @vercel/functions (Vercel Functions runtime)
 * 3. Fire-and-forget (non-Vercel environments)
 */
async function scheduleBackgroundTask(task: () => Promise<void>): Promise<void> {
  const after = await resolveAfter();
  if (after) {
    try {
      after(task);
      verboseLog('Background task scheduled with next/server after()');
      return;
    } catch {
      // after() throws when called outside a Next.js request scope; fall through
    }
  }

  const pending = task();
  if (typeof waitUntil === 'function') {
    try {
      waitUntil(pending);
      verboseLog('Background task scheduled with waitUntil()');
      return;
    } catch {
      // waitUntil is unavailable outside Vercel; fall through
    }
  }

  pending.catch(() => {});
  verboseLog('Background task scheduled as fire-and-forget (no after()/waitUntil available)');
}

/**
 * Verbose logger that only logs when CACHED_MIDDLEWARE_FETCH_LOGGER=1
 */
function verboseLog(...args: any[]): void {
  if (process.env.CACHED_MIDDLEWARE_FETCH_LOGGER === '1') {
    console.log('[cached-middleware-fetch]', ...args);
  }
}

// These headers are intentionally excluded from the key. Responses that
// explicitly vary on them must never be reused.
const traceHeaders = new Set(['traceparent', 'tracestate']);
const maxKeyBodyBytes = 2 * 1024 * 1024;

async function sha256(value: string | ArrayBuffer): Promise<string> {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value);
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  }

  const { createHash } = await import('crypto');
  return createHash('sha256').update(bytes).digest('hex');
}

// Snapshot serialized bytes (including multipart files) without consuming
// the origin's stream. Never use a partial digest for an oversized upload.
async function snapshotBody(stream: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<ArrayBuffer | undefined> {
  const reader = stream.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (!(value instanceof Uint8Array) || size + value.byteLength > maxKeyBodyBytes) {
        // Cancelling a tee branch can wait for the origin to read its branch.
        cancel();
        return undefined;
      }
      size += value.byteLength;
      if (value.byteLength) chunks.push(new Uint8Array(value));
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes.buffer;
}

async function prepareCacheRequest(input: Request, prefix = '') {
  let request = input;
  let body: string | null = null;
  if (input.body) {
    const bytes = await snapshotBody(input.clone().body!, input.signal);
    if (bytes === undefined) return undefined;
    // A stream tee may share mutable chunks. Forward the exact snapshot we hash.
    request = new Request(input, { body: bytes, referrer: input.referrer, referrerPolicy: input.referrerPolicy });
    body = await sha256(bytes);
  }
  const headers: [string, string][] = [];
  request.headers.forEach((value, name) => {
    if (!traceHeaders.has(name)) headers.push([name, value]);
  });
  const cacheKey = await sha256(JSON.stringify([
    'cached-middleware-fetch-next:v2', // Never read v1 entries keyed without Request credentials.
    prefix,
    request.url,
    request.method,
    headers,
    request.mode,
    request.redirect,
    request.credentials,
    request.referrer,
    request.referrerPolicy,
    request.integrity,
    request.cache,
    body,
  ]));
  void input.body?.cancel().catch(() => {});
  return { request, cacheKey };
}

// We cannot satisfy no-cache by revalidating before every reuse. Treat it
// like no-store, including field-qualified directives such as private="...".
const preventsReuse = /(?:^|,)\s*(?:private|no-store|no-cache|must-revalidate|proxy-revalidate)\s*(?:=|,|$)/i;
const zeroLifetime = /(?:^|,)\s*(?:max-age|s-maxage)\s*=\s*"?0+"?\s*(?:,|$)/i;

function canShareResponse(request: Request, headers: Headers): boolean {
  const control = headers.get('cache-control') ?? '';
  if (headers.has('set-cookie') || preventsReuse.test(control) || zeroLifetime.test(control)) return false;

  // Never infer permission to store credentials from a quoted extension.
  const hasCredentials =
    request.headers.has('authorization') ||
    request.headers.has('cookie') ||
    request.headers.has('proxy-authorization');
  if (hasCredentials && (control.includes('"') || !/(?:^|,)\s*public\s*(?:,|$)/i.test(control))) {
    return false;
  }

  // All other request header names and values already participate in the key.
  const vary = headers.get('vary')?.toLowerCase().split(',') ?? [];
  return !vary.some(name => name.trim() === '*' || traceHeaders.has(name.trim()));
}

/**
 * Check if a cache entry has expired (not just stale)
 */
function isCacheEntryExpired(entry: CacheEntry): boolean {
  if (!entry.expiresAt) {
    // No expiry set, consider valid
    return false;
  }
  
  return Date.now() > entry.expiresAt;
}

/**
 * Check if a cache entry needs revalidation
 */
function needsRevalidation(entry: CacheEntry): boolean {
  if (!entry.revalidateAfter) {
    // No revalidation time set
    return false;
  }
  
  return Date.now() > entry.revalidateAfter;
}

/**
 * Convert a Response object to a serializable cache entry
 */
async function responseToCache(response: Response, options?: CachedFetchOptions): Promise<CacheEntry> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  
  const contentType = response.headers.get('content-type') || '';
  const shouldTreatAsText = /^(text\/|application\/(json|javascript|xml|x-www-form-urlencoded)|image\/svg\+xml)/i.test(contentType);
  let data: string;
  let isBinary = false;
  if (shouldTreatAsText) {
    data = await response.text();
  } else {
    const buffer = await response.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    data = toBase64(bytes);
    isBinary = true;
  }
  const now = Date.now();
  
  // Calculate revalidation and expiry times
  let revalidateAfter: number | undefined;
  let expiresAt: number | undefined;
  
  const revalidate = options?.next?.revalidate;
  const expires = options?.next?.expires;
  
  if (revalidate === false) {
    // Never revalidate, but set a default expiry of 365 days
    expiresAt = now + (365 * 24 * 60 * 60 * 1000);
  } else if (typeof revalidate === 'number' && revalidate > 0) {
    revalidateAfter = now + (revalidate * 1000);
    
    // Set expiry time
    if (expires && expires > revalidate) {
      expiresAt = now + (expires * 1000);
    } else {
      // Default expiry: 24 hours or 10x revalidate time, whichever is larger
      const defaultExpiry = Math.max(86400, revalidate * 10);
      expiresAt = now + (defaultExpiry * 1000);
    }
  }
  
  return {
    data,
    headers,
    status: response.status,
    statusText: response.statusText,
    timestamp: now,
    revalidateAfter,
    expiresAt,
    tags: options?.next?.tags,
    isBinary,
    contentType: contentType || undefined,
  };
}

/**
 * Convert a cache entry back to a Response object with cache status headers
 */
function cacheToResponse(entry: CacheEntry, headers: Headers, cacheStatus: 'HIT' | 'STALE'): Response {
  headers.delete('content-length');
  if (entry.contentType && !headers.get('content-type')) {
    headers.set('content-type', entry.contentType);
  }
  
  // Add cache status headers
  const now = Date.now();
  const cacheAge = Math.floor((now - entry.timestamp) / 1000);
  headers.set('X-Cache-Status', cacheStatus);
  headers.set('X-Cache-Age', cacheAge.toString());
  
  if (entry.expiresAt) {
    const expiresIn = Math.max(0, Math.floor((entry.expiresAt - now) / 1000));
    headers.set('X-Cache-Expires-In', expiresIn.toString());
  }
  
  let body: BodyInit | null = entry.data;
  if (entry.status === 204 || entry.status === 205) {
    body = null;
  } else if (entry.isBinary) {
    const bytes = fromBase64(entry.data as string);
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as unknown as ArrayBuffer;
    body = ab;
  }
  return new Response(body, {
    status: entry.status,
    statusText: entry.statusText,
    headers,
  });
}

/**
 * Clean fetch options by removing custom properties
 */
function cleanFetchOptions(options?: CachedFetchOptions): RequestInit | undefined {
  if (!options) return undefined;
  
  // Create a copy without our custom properties
  const { cache, next, ...rest } = options;
  const cleanOptions: RequestInit & { duplex?: 'half' } = rest;
  // Node requires duplex for a streaming RequestInit body.
  if (typeof ReadableStream !== 'undefined' && cleanOptions.body instanceof ReadableStream) {
    cleanOptions.duplex ??= 'half';
  }
  
  // 'auto no cache' has no native equivalent; inherit the input mode.
  if (cache === 'no-store' || cache === 'force-cache') {
    cleanOptions.cache = cache;
  }
  
  return cleanOptions;
}

function toBase64(bytes: Uint8Array): string {
  // @ts-ignore - Buffer may be available in Node runtime
  if (typeof Buffer !== 'undefined') {
    // @ts-ignore
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  // @ts-ignore - btoa available in Edge/Web runtimes
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array {
  // @ts-ignore - Buffer may be available in Node runtime
  if (typeof Buffer !== 'undefined') {
    // @ts-ignore
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }
  // @ts-ignore - atob available in Edge/Web runtimes
  const binary = atob(b64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function computeTTL(expiresAt?: number): number {
  if (!expiresAt) return 86400;
  const ttl = Math.floor((expiresAt - Date.now()) / 1000);
  return Math.max(60, ttl);
}

/**
 * Expire every cache entry created with the given tag(s) via `next.tags`.
 *
 * Thin wrapper over Vercel Runtime Cache's `expireTag()`; expirations
 * propagate across all regions. Can be called from a Route Handler, Server
 * Action, or proxy.ts.
 */
export async function expireTag(tag: string | string[]): Promise<void> {
  verboseLog(`Expiring cache tag(s): ${Array.isArray(tag) ? tag.join(', ') : tag}`);
  await getCache().expireTag(tag);
}

function asMiss(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('X-Cache-Status', 'MISS');
  headers.set('X-Cache-Age', '0');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * A fetch wrapper that uses Vercel Runtime Cache for caching.
 * Mimics the Next.js Data Cache fetch API for use in proxy.ts (formerly
 * middleware.ts), where Next's built-in fetch caching has no effect.
 */
export async function cachedFetch(
  input: RequestInfo | URL,
  init?: CachedFetchOptions
): Promise<Response> {
  // Apply native Request inheritance and init overrides once, before any
  // asynchronous work. Never key a different request from the one we send.
  let request = new Request(input, cleanFetchOptions(init));
  request.signal.throwIfAborted();
  const { method, url } = request;
  verboseLog(`Starting cachedFetch: ${cacheEntryName(method, url)}`, {
    cacheOption: request.cache,
    revalidate: init?.next?.revalidate,
    expires: init?.next?.expires,
    tags: init?.next?.tags,
  });

  if (
    (method !== 'GET' && method !== 'POST' && method !== 'PUT') ||
    (request.cache !== 'default' && request.cache !== 'force-cache') ||
    init?.next?.revalidate === 0 ||
    preventsReuse.test(request.headers.get('cache-control') ?? '')
  ) {
    verboseLog('Skipping shared cache');
    return asMiss(await fetch(request));
  }

  const prepared = await prepareCacheRequest(request, init?.next?.fetchCacheKeyPrefix).catch(error => {
    if (request.signal.aborted) {
      void request.body?.cancel().catch(() => {});
      request.signal.throwIfAborted();
    }
    console.error('[cached-middleware-fetch] Cache key generation failed:', error);
    return undefined;
  });
  request.signal.throwIfAborted();
  if (!prepared) return asMiss(await fetch(request));
  request = prepared.request;
  const { cacheKey } = prepared;

  let cache: ReturnType<typeof getCache>;
  let stale: Response | undefined;
  try {
    // The SDK's default hash truncates keys to 32 bits. Keep the full SHA-256.
    cache = getCache({ keyHashFunction: key => key });
    verboseLog(`Looking up cache entry for key: ${cacheKey}`);
    const entry = await cache.get(cacheKey) as CacheEntry | null;
    request.signal.throwIfAborted();
    if (
      entry && typeof entry.status === 'number' && entry.status >= 200 && entry.status < 300 &&
      typeof entry.data === 'string' && entry.headers && !isCacheEntryExpired(entry)
    ) {
      const headers = new Headers(entry.headers);
      if (!canShareResponse(request, headers)) {
        await cache.delete(cacheKey);
      } else if (!needsRevalidation(entry)) {
        verboseLog('Cache HIT');
        return cacheToResponse(entry, headers, 'HIT');
      } else {
        stale = cacheToResponse(entry, headers, 'STALE');
      }
    }
  } catch (error) {
    request.signal.throwIfAborted();
    console.error('[cached-middleware-fetch] Cache lookup failed:', error);
    return asMiss(await fetch(request));
  }

  // The same privacy checks apply to foreground writes and SWR. If the
  // origin switches to a private response, retire the previous public copy.
  const updateCache = async (response: Response, refresh: boolean) => {
    if (response.status === 401 || response.status === 403 || !canShareResponse(request, response.headers)) {
      if (refresh) await cache.delete(cacheKey);
      return;
    }
    if (!response.ok) return;

    const entry = await responseToCache(refresh ? response : response.clone(), init);
    const ttl = computeTTL(entry.expiresAt);
    verboseLog(`Storing in cache with TTL: ${ttl}s`);
    const write = cache.set(cacheKey, entry, cacheSetOptions(entry, ttl, method, url));
    if (refresh) {
      await write;
    } else {
      write.catch(error => console.error('[cached-middleware-fetch] Failed to cache response:', error));
    }
  };

  if (stale) {
    verboseLog('Cache STALE - triggering background refresh');
    await scheduleBackgroundTask(async () => {
      try {
        await updateCache(await fetch(request), true);
      } catch (error) {
        console.error('[cached-middleware-fetch] Background refresh failed:', error);
      }
    });
    return stale;
  }

  // Do not retry a failed origin request or re-send an already consumed body
  // if serializing/storing the response fails.
  verboseLog('Cache MISS - fetching from origin');
  const response = await fetch(request);
  try {
    await updateCache(response, false);
  } catch (error) {
    console.error('[cached-middleware-fetch] Failed to cache response:', error);
  }
  return asMiss(response);
}

// Export as default for easier drop-in replacement
export default cachedFetch;

// Named exports for specific use cases
export { cachedFetch as fetch };
