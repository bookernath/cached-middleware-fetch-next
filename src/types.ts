/**
 * Extended fetch options that mirror Next.js fetch API
 * 
 * The returned Response will include cache status headers:
 * - X-Cache-Status: 'HIT' | 'MISS' | 'STALE'
 * - X-Cache-Age: Age of cached data in seconds (0 for fresh/miss)
 * - X-Cache-Expires-In: Time until cache expires in seconds (if applicable)
 */
export interface CachedFetchOptions extends Omit<RequestInit, 'cache'> {
  /**
   * Configure how the request should interact with the cache.
   * - 'auto no cache' (default): Inherit the input Request's cache mode.
   * - 'no-store': Bypass the shared cache. Use for personal data and side effects.
   * - 'force-cache': Look for a match first. Does not override response privacy.
   */
  cache?: 'auto no cache' | 'no-store' | 'force-cache';
  
  /**
   * Next.js specific options
   */
  next?: {
    /**
     * Set the revalidation time for SWR-style caching (in seconds)
     * - false: Never revalidate (default expiry: 365 days)
     * - 0: Prevent caching
     * - number: Revalidate after specified seconds
     */
    revalidate?: false | 0 | number;
    
    /**
     * Set the absolute expiry time for cache entries (in seconds)
     * Defaults to 365 days for revalidate: false; otherwise the larger of 24 hours and 10x revalidate.
     * Must be positive and greater than any numeric revalidation interval.
     */
    expires?: number;
    
    /**
     * Cache tags for on-demand invalidation. Different tag sets use separate entries.
     * Tags are attached to the Vercel Runtime Cache entry, so entries can be
     * expired with this package's `expireTag()` (or `getCache().expireTag()`
     * from @vercel/functions). Next's `revalidateTag()` does NOT affect the
     * Runtime Cache.
     */
    tags?: string[];
    
    /**
     * Optional prefix for cache key generation
     */
    fetchCacheKeyPrefix?: string;
  };
}

/**
 * Cache entry structure
 */
export interface CacheEntry {
  data: any;
  headers: Record<string, string>;
  status: number;
  statusText: string;
  timestamp: number;
  revalidateAfter?: number; // Timestamp when revalidation should occur
  expiresAt?: number; // Timestamp when cache entry expires
  tags?: string[];
  // Binary metadata for safe replay
  isBinary?: boolean;
  contentType?: string;
}


