# cached-middleware-fetch-next

A Next.js fetch wrapper for `proxy.ts` (formerly `middleware.ts`) that uses Vercel Runtime Cache as its caching backend. It is a drop-in replacement for `fetch` that mimics the Next.js Data Cache API in proxy, where Next's built-in fetch caching has no effect.

[![NPM Version](https://img.shields.io/npm/v/cached-middleware-fetch-next.svg)](https://www.npmjs.com/package/cached-middleware-fetch-next)
[![Official Website](https://img.shields.io/badge/website-cached--middleware--fetch--next.dev-blue.svg)](https://cached-middleware-fetch-next.dev/)
[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/bookernath/cached-middleware-fetch-next)


> **Upgrading from 0.10.1:** Cache keys now include the effective expiry, revalidation interval and tag set, so expect a cold cache. On a miss, **consume the whole response body** to populate the cache. Checking only headers or status no longer warms a response with a body. If a refresh grows beyond the entry limit, the previous entry is removed rather than continuing to serve obsolete data.

## Installation

```bash
npm install cached-middleware-fetch-next
# or
yarn add cached-middleware-fetch-next
# or
pnpm add cached-middleware-fetch-next
```

## Demo

🚀 **[Live Demo Application](https://cached-middleware-fetch-next-example.vercel.app/)** - See the cache in action with real-time cache status headers and performance metrics.

The code for the demo can be found here: https://github.com/bookernath/middleware-cache-test

## Why?

The Next.js docs for [Proxy](https://nextjs.org/docs/app/getting-started/proxy) state:

> Using `fetch` with `options.cache`, `options.next.revalidate`, or `options.next.tags`, has no effect in Proxy.

The Data Cache, `unstable_cache`, and `use cache` are likewise unavailable in `proxy.ts`. If you need to call an API on every request (route resolution, feature flags, tenant lookup, redirects from a CMS) you would otherwise hit the origin every time.

This package solves that by wrapping `fetch` with [Vercel Runtime Cache](https://vercel.com/docs/caching/runtime-cache), the regional cache Vercel exposes to functions, routing middleware, and builds, and by adding stale-while-revalidate on top. You keep the familiar `next: { revalidate, tags }` API.

## Features

- 🚀 Drop-in replacement for `fetch` in `proxy.ts`
- 💾 Uses Vercel Runtime Cache for persistence across invocations
- 🔄 Supports Next.js fetch options (`cache`, `next.revalidate`, `next.tags`)
- ⏱️ **SWR (Stale-While-Revalidate)** caching using `after()` (or `waitUntil()` as a fallback)
- 🏷️ **Tag-based expiry** via `expireTag()`, backed by Runtime Cache tags
- 🎯 Automatic cache key generation (includes body for proper POST/PUT caching)
- 📊 **GraphQL Support** - Caches POST requests with different queries separately
- 📈 **Cache Status Headers** - Get detailed cache information via response headers
- ⚡ Graceful fallback to regular fetch if cache operations fail
- 📦 Lightweight with no runtime dependencies beyond `@vercel/functions`

## Usage

### Basic Usage

```typescript
// proxy.ts
import { NextRequest, NextResponse } from 'next/server';
import { cachedFetch } from 'cached-middleware-fetch-next';

export async function proxy(request: NextRequest) {
  // Cached in Vercel Runtime Cache
  const response = await cachedFetch('https://api.example.com/data', {
    next: { revalidate: 60 },
  });
  const data = await response.json();

  // Use the data in your routing logic
  return NextResponse.next();
}
```

If you are still on `middleware.ts`, the same code works with `export async function middleware(...)`.

### Shared cache safety

Use this cache for data that is safe to reuse. For personal data, session endpoints, or operations with side effects, use native `fetch` or explicitly bypass the cache:

```typescript
const response = await cachedFetch(profileRequest, { cache: 'no-store' });
```

- A `Request` input supplies its method, headers, body and fetch options. As with native `fetch`, passing `init.headers` **replaces** the input headers rather than merging them.
- Requests with `Authorization`, `Proxy-Authorization` or `Cookie` require an explicit `Cache-Control: public` response to be stored. Even then, different credentials have different cache keys. Never mark personalized data public just to enable caching.
- Responses with `Set-Cookie`, `Cache-Control: private`, `no-store` or `no-cache` are returned to the caller but not cached. The same restrictions apply to background refreshes and cannot be overridden by `force-cache`.
- Zero `max-age` or `s-maxage`, `must-revalidate` and `proxy-revalidate` also prevent storage. A background refresh that returns 401 or 403 evicts the previous entry.
- `Vary: *` and responses that vary on `traceparent` or `tracestate` are not cached. Other request headers are already part of the key.

**Upgrading from 0.10.0 or earlier:** The new key format intentionally ignores old entries. Upgrade and redeploy all consumers, including any older deployments still serving traffic. Changing keys does not delete previously stored data; purge affected Runtime Cache entries if they may contain private data.

### Using Next.js Cache Options

The wrapper supports the same caching options as Next.js's extended fetch API:

```typescript
import { cachedFetch } from 'cached-middleware-fetch-next';

// Look up a shareable response in the cache
const response1 = await cachedFetch('https://api.example.com/data', {
  cache: 'force-cache'
});

// No store - bypass cache entirely
const response2 = await cachedFetch('https://api.example.com/data', {
  cache: 'no-store'
});

// Revalidate after 60 seconds
const response3 = await cachedFetch('https://api.example.com/data', {
  next: { revalidate: 60 }
});

// Skip background revalidation (365-day default expiry)
const response4 = await cachedFetch('https://api.example.com/data', {
  next: { revalidate: false }
});

// Cache with tags for on-demand expiry (see "Tag-based Expiry" below)
const response5 = await cachedFetch('https://api.example.com/data', {
  next: { tags: ['api-data', 'products'] }
});

// Use custom cache key prefix for multi-tenant scenarios
const response6 = await cachedFetch('https://api.example.com/data', {
  next: { 
    revalidate: 300,
    fetchCacheKeyPrefix: `tenant-${tenantId}` 
  }
});

// SWR-style caching with separate revalidate and expiry times
const response7 = await cachedFetch('https://api.example.com/data', {
  next: {
    revalidate: 3600,  // Check for fresh data after 1 hour
    expires: 86400     // Keep stale data for up to 24 hours
  }
});
```

### SWR (Stale-While-Revalidate) Caching

Runtime Cache has no built-in stale-while-revalidate, so this package implements it:

1. **Immediate Response**: Always returns cached data immediately if available (even if stale)
2. **Background Refresh**: If data is stale (past `revalidate` time) but not expired, triggers a background refresh
3. **Non-blocking**: The user gets the stale data immediately while fresh data is fetched in the background

The background refresh is scheduled with Next's first-party [`after()`](https://nextjs.org/docs/app/api-reference/functions/after) when available (Next 15.1+, supported in proxy), and falls back to `waitUntil()` from `@vercel/functions`, then to fire-and-forget outside Vercel.

```typescript
// Example: Product data that updates hourly but can be stale for a day
const response = await cachedFetch('https://api.example.com/products', {
  next: {
    revalidate: 3600,  // Consider stale after 1 hour
    expires: 86400     // But keep serving stale data for up to 24 hours
  }
});
```

### Tag-based Expiry

Tags passed via `next.tags` are attached to the underlying Runtime Cache entry. Expire them on demand with `expireTag()`, for example from a Route Handler that receives a CMS webhook:

```typescript
// app/api/revalidate/route.ts
import { expireTag } from 'cached-middleware-fetch-next';

export async function POST(request: Request) {
  const { tag } = await request.json();
  await expireTag(tag);            // or expireTag(['routes', 'products'])
  return Response.json({ ok: true });
}
```

Expirations propagate to every region within a few hundred milliseconds. Note that Next's `revalidateTag()` and `revalidatePath()` operate on the Data Cache and do **not** affect Runtime Cache entries; use `expireTag()` from this package (or `getCache().expireTag()` from `@vercel/functions`).

### Cache Status Headers

Every response from `cachedFetch` includes cache status information via headers:

```typescript
const response = await cachedFetch('https://api.example.com/data', {
  next: { revalidate: 300 }
});

// Check cache status
const cacheStatus = response.headers.get('X-Cache-Status'); // 'HIT' | 'MISS' | 'STALE'
const cacheAge = response.headers.get('X-Cache-Age'); // Age in seconds
const expiresIn = response.headers.get('X-Cache-Expires-In'); // Time until expiry (if applicable)

console.log(`Cache ${cacheStatus}: ${cacheAge}s old, expires in ${expiresIn}s`);
```

**Cache Status Values:**
- **`HIT`**: Fresh cached data served instantly
- **`STALE`**: Cached data served instantly, background refresh triggered  
- **`MISS`**: No cached data available, fetched from origin

**Example Usage in Proxy:**
```typescript
export async function proxy(request: NextRequest) {
  const response = await cachedFetch('https://api.example.com/data', {
    next: { revalidate: 60 }
  });
  
  const cacheStatus = response.headers.get('X-Cache-Status');
  
  // Add cache info to your response
  return NextResponse.next({
    headers: {
      'X-Cache-Info': `${cacheStatus} (${response.headers.get('X-Cache-Age')}s old)`
    }
  });
}
```

### GraphQL Support

The package fully supports caching GraphQL queries sent via POST requests. Each unique query (based on the request body) gets its own cache entry:

```typescript
// Example: Caching GraphQL queries
const response = await cachedFetch('https://api.example.com/graphql', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    query: `
      query GetProducts($category: String!) {
        products(category: $category) {
          id
          name
          price
        }
      }
    `,
    variables: { category: 'electronics' }
  }),
  next: {
    revalidate: 3600,  // Cache for 1 hour
    tags: ['products', 'electronics']
  }
});

const data = await response.json();

// Different queries or variables will have different cache keys
// So this query will be cached separately:
const response2 = await cachedFetch('https://api.example.com/graphql', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    query: `query GetProducts($category: String!) { ... }`,
    variables: { category: 'clothing' }  // Different variable = different cache key
  }),
  next: { revalidate: 3600 }
});
```

### Real-World Example: Route Resolution in Proxy

```typescript
// proxy.ts
import { NextRequest, NextResponse } from 'next/server';
import { cachedFetch } from 'cached-middleware-fetch-next';

export async function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  
  // Cache route resolution for 30 minutes
  const routeResponse = await cachedFetch(
    `https://api.example.com/routes?path=${pathname}`,
    {
      next: { 
        revalidate: 1800, // 30 minutes
        tags: ['routes']  // expireTag('routes') when routes change
      }
    }
  );
  
  const route = await routeResponse.json();
  
  if (route.redirect) {
    return NextResponse.redirect(new URL(route.redirect, request.url));
  }
  
  if (route.rewrite) {
    return NextResponse.rewrite(new URL(route.rewrite, request.url));
  }
  
  return NextResponse.next();
}
```

### Using as a Drop-in Replacement

You can also import it as `fetch` for easier migration:

```typescript
import { fetch } from 'cached-middleware-fetch-next';

// Now you can use it exactly like native fetch
const response = await fetch('https://api.example.com/data', {
  next: { revalidate: 300 }
});
```

## Debugging and Verbose Logging

Enable detailed logging to understand caching behavior and troubleshoot issues by setting the `CACHED_MIDDLEWARE_FETCH_LOGGER` environment variable:

```bash
export CACHED_MIDDLEWARE_FETCH_LOGGER=1
```

When enabled, you'll see detailed logs for all caching operations:

```typescript
// With verbose logging enabled
const response = await cachedFetch('https://api.example.com/data', {
  next: { revalidate: 300, tags: ['api-data'] }
});

// Console output:
// [cached-middleware-fetch] Starting cachedFetch: GET https://api.example.com/data {
//   cacheOption: 'default',
//   revalidate: 300,
//   expires: undefined,
//   tags: ['api-data']
// }
// [cached-middleware-fetch] Looking up cache entry for key: a1b2c3d4e5f6...
// [cached-middleware-fetch] Cache HIT
```

**Logged Information:**
- Request details (method, URL, cache options)
- Cache key generation
- Cache lookup results (HIT/MISS/STALE)
- Background refresh operations (SWR) and which scheduler was used
- Cache storage operations with TTL
- Fallback scenarios

**Environment Variable Values:**
- `CACHED_MIDDLEWARE_FETCH_LOGGER=1` - Enable verbose logging
- `CACHED_MIDDLEWARE_FETCH_LOGGER=0` or unset - Disable verbose logging (default)

Cache entries are also named `"<METHOD> <origin><pathname>"` in Runtime Cache, so they are easy to find in Vercel's observability tooling. The query string and fragment are deliberately excluded from the name so tokens or API keys in the URL are never shown in plaintext; they still contribute to the (hashed) cache key.

## API Reference

### `cachedFetch(input, init?)`

#### Parameters

- `input`: `RequestInfo | URL` - The resource to fetch
- `init?`: `CachedFetchOptions` - Extended fetch options

#### Returns

A `Promise<Response>` that resolves to a Response object with additional cache status headers:

- `X-Cache-Status`: `'HIT' | 'MISS' | 'STALE'` - Cache status
- `X-Cache-Age`: `string` - Age of cached data in seconds (0 for fresh/miss)  
- `X-Cache-Expires-In`: `string` - Time until cache expires in seconds (if applicable)

#### CachedFetchOptions

Extends the standard `RequestInit` with:

```typescript
interface CachedFetchOptions extends RequestInit {
  cache?: 'auto no cache' | 'no-store' | 'force-cache';
  next?: {
    revalidate?: false | 0 | number;
    expires?: number; // absolute expiry in seconds (must be > revalidate)
    tags?: string[];
    fetchCacheKeyPrefix?: string;
  };
}
```

#### Cache Options

- `'force-cache'`: Look for a match first, subject to the [shared cache safety rules](#shared-cache-safety)
- `'no-store'`: Always fetch from the remote server, bypass cache
- `'auto no cache'` (default): Use the input request's cache mode and cache eligible responses

#### Revalidation Options

- `revalidate`:
  - `false`: Never revalidate (default expiry: 365 days)
  - `0`: Prevent caching (same as `cache: 'no-store'`)
  - `number`: Time in seconds before data is considered stale

- `expires`:
  - `number`: Absolute expiry time in seconds (must be greater than `revalidate`)
  - Works with or without `revalidate`, including `revalidate: false`. Defaults to 365 days for `false`, otherwise 24 hours or 10x the revalidation interval, whichever is larger.
  - Non-positive or non-finite lifetimes and expiry at or before the revalidation interval bypass the cache.

- `tags`:
  - `string[]`: Runtime Cache tags attached to the entry, for use with `expireTag()`

### `expireTag(tag)`

- `tag`: `string | string[]` - Tag(s) to expire
- Returns `Promise<void>`. Expires every Runtime Cache entry that was stored with any of the given tags.

## How It Works

1. **Cache Key Generation**: Uses one normalized request for both the key and the origin fetch:
   - Hashes the URL, method, headers, body digest, and fetch settings with SHA-256
   - Reads the exact body bytes from a clone, including multipart file contents. Different multipart boundaries produce different keys. Bodies over 2 MiB bypass the cache rather than hashing a partial upload. Use `cache: 'no-store'` for streaming uploads to avoid buffering.
   - Automatically removes 'traceparent' and 'tracestate' headers to prevent cache fragmentation
   - Supports custom cache key prefixes via `next.fetchCacheKeyPrefix`
   - Includes the effective revalidation interval, expiry and tag set. Different policies get separate entries. Tag order and duplicates do not matter. The v3 key format starts with a cold cache and does not delete older entries.

2. **SWR Caching Strategy**:
   - Returns cached data immediately, even if stale
   - Refreshes stale data in the background via `after()` / `waitUntil()`
   - Separates revalidation time from expiry time for optimal performance
   - Concurrent stale reads share one in-flight refresh per key within a runtime instance. Other instances and regions can refresh independently.

3. **Response streaming**: On a miss, read the response body to completion to populate Runtime Cache. The caller gets chunks as they arrive; cancelled, failed or unread streams do not populate the cache. Writes are best effort and may still be pending on the next request. Responses are stored as bytes, including text with non-UTF-8 encodings.

4. **Automatic Expiry**: Honors both revalidation and expiry times

5. **Graceful Degradation**: Falls back to regular fetch if cache operations fail

## Requirements

- Node.js 20 or later
- Next.js 15.1 or later (`after()` support; Next 16 recommended, where `proxy.ts` runs on the Node.js runtime)
- `@vercel/functions` 3.0 or later
- Deployed on Vercel for persistent caching (Runtime Cache is a Vercel feature)

## Environment behavior

- **On Vercel** (proxy, functions, routing middleware): entries persist in Runtime Cache per region, and background refresh runs after the response is sent.
- **Outside Vercel** (`next dev`, tests, other hosts): `@vercel/functions` logs `Runtime Cache unavailable in this environment. Falling back to in-memory cache.` once and uses a process-local in-memory cache. Caching, SWR, and `expireTag()` all still work, but entries are not shared across processes or restarts.
- **If a cache operation throws**: the request falls through to a plain `fetch` and is returned with `X-Cache-Status: MISS`.

Both the Node.js runtime (the default for `proxy.ts` in Next 16) and the deprecated Edge runtime are supported.

## Limitations

- Only caches successful responses (2xx status codes)
- Only caches GET, POST, and PUT requests
- Next's `revalidateTag()` / `revalidatePath()` do not affect Runtime Cache; use `expireTag()`
- Event streams bypass storage. The wrapper skips entries larger than 2 MiB including metadata and base64 encoding (just under 1.5 MiB of raw body). Oversized responses still stream to the caller.
- Runtime Cache limits apply (2 MB per entry, 128 tags per entry at the time of writing; check the [Vercel docs](https://vercel.com/docs/caching/runtime-cache))

## Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

## License

MIT
