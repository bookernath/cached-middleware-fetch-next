import { waitUntil } from '@vercel/functions';
import type { CachedFetchOptions, CacheEntry } from './types';

export type CachePolicy = {
  revalidate?: number;
  expires: number;
  tags?: string[];
};

// Snapshot the caller's policy before the first await. Equivalent tag sets
// must share a key, and the stored tags must match the ones we hashed.
export function cachePolicy(next: CachedFetchOptions['next']): CachePolicy | undefined {
  const revalidate = next?.revalidate;
  const interval = revalidate === false ? undefined : revalidate;
  if (interval !== undefined && (!Number.isFinite(interval) || interval <= 0)) return;

  const expires = next?.expires ?? (revalidate === false ? 365 * 86400 : Math.max(86400, (interval ?? 0) * 10));
  if (!Number.isFinite(expires * 1000) || expires <= (interval ?? 0)) return;

  const tags = next?.tags?.length ? [...new Set(next.tags)].sort() : undefined;
  return { revalidate: interval, expires, tags };
}

const maxEntryBytes = 2 * 1024 * 1024;
// Base64 encodes every three bytes as four ASCII characters.
const maxBodyBytes = maxEntryBytes / 4 * 3;

function toBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

// Grow geometrically so even a stream of tiny chunks has bounded overhead.
class Capture {
  private bytes = new Uint8Array(0);
  private size = 0;

  append(chunk: Uint8Array): boolean {
    const size = this.size + chunk.byteLength;
    if (size > maxBodyBytes) return false;
    if (size > this.bytes.length) {
      const next = new Uint8Array(Math.min(maxBodyBytes, Math.max(size, this.bytes.length * 2)));
      next.set(this.bytes);
      this.bytes = next;
    }
    this.bytes.set(chunk, this.size);
    this.size = size;
    return true;
  }

  entry(response: Response, policy: CachePolicy): CacheEntry | undefined {
    const headers: Record<string, string> = Object.create(null);
    response.headers.forEach((value, key) => { headers[key] = value; });
    const timestamp = Date.now();
    const entry: CacheEntry = {
      data: '',
      isBinary: true,
      headers,
      status: response.status,
      statusText: response.statusText,
      timestamp,
      revalidateAfter: policy.revalidate && timestamp + policy.revalidate * 1000,
      expiresAt: timestamp + policy.expires * 1000,
      tags: policy.tags,
    };
    // The empty data field already accounts for the quotes; base64 needs no JSON escaping.
    const metadata = new TextEncoder().encode(JSON.stringify(entry)).length;
    if (metadata + Math.ceil(this.size / 3) * 4 > maxEntryBytes) return;
    entry.data = toBase64(this.bytes.subarray(0, this.size));
    return entry;
  }
}

// No tee: the caller drives the stream and cancellation propagates upstream.
// SWR has no caller, so stop reading as soon as the entry cannot fit.
export async function captureResponse(
  response: Response,
  policy: CachePolicy,
  refresh: boolean,
  store: (entry: CacheEntry | undefined) => Promise<void>,
): Promise<Response['body']> {
  let capture: Capture | undefined = new Capture();
  const commit = async () => {
    try {
      await store(capture?.entry(response, policy));
    } catch (error) {
      console.error('[cached-middleware-fetch] Failed to cache response:', error);
    }
  };

  const finish = () => {
    if (!capture) return;
    const pending = commit();
    if (refresh) return pending;
    // Don't hold the final byte of the response hostage to cache I/O.
    try {
      waitUntil(pending);
    } catch {
      // Outside a request context the already-started write is best effort.
    }
  };

  if (!response.body) {
    await finish();
    return null;
  }
  if (Number(response.headers.get('content-length')) > maxBodyBytes ||
      /^text\/event-stream(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
    if (!refresh) return response.body;
    void response.body.cancel().catch(() => {});
    await store(undefined);
    return null;
  }
  type Chunk = Uint8Array<ArrayBuffer>;
  const stream = response.body.pipeThrough(new TransformStream<Chunk, Chunk>({
    transform(chunk, controller) {
      if (capture && !capture.append(chunk)) {
        capture = undefined;
        if (refresh) {
          controller.terminate();
          return;
        }
      }
      controller.enqueue(chunk);
    },
    flush: finish,
  }));
  if (!refresh) return stream;
  await stream.pipeTo(new WritableStream());
  if (!capture) await store(undefined);
  return null;
}
