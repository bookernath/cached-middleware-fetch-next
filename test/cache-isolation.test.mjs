import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { getCache } from '@vercel/functions';
import { createRequire } from 'node:module';
import * as esm from '../dist/index.mjs';

const cjs = createRequire(import.meta.url)('../dist/index.js');
describe('ESM', () => suite(esm));
describe('CommonJS', () => suite(cjs));

const url = 'https://origin.invalid/data';

// Exercise the real SDK's key transformation, but keep storage, background
// tasks, and the origin local to each test. No Vercel or network access.
function setup(t, respond) {
  const entries = new Map();
  const pending = [];
  const requests = [];
  const cache = {
    get: async key => entries.get(key),
    set: async (key, entry) => entries.set(key, structuredClone(entry)),
    delete: async key => entries.delete(key),
  };
  const runtime = { cache, waitUntil: task => pending.push(task) };
  const context = Symbol.for('@vercel/request-context');
  const previous = globalThis[context];
  globalThis[context] = { get: () => runtime };
  t.after(() => {
    if (previous === undefined) delete globalThis[context];
    else globalThis[context] = previous;
  });
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    return respond(request, requests.length);
  });
  return { entries, pending, requests, cache, runtime };
}

async function expectResponse(promise, body, status = 'MISS') {
  const response = await promise;
  assert.equal(await response.text(), body);
  assert.equal(response.headers.get('x-cache-status'), status);
  return response;
}

function suite({ cachedFetch, fetch, default: defaultFetch }) {
  test('all fetch exports share the same implementation', () => {
    assert.equal(fetch, cachedFetch);
    assert.equal(defaultFetch, cachedFetch);
  });

  test('a private response and its cookies reach only the original caller', async t => {
    const { entries, requests } = setup(t, request => {
      const user = request.headers.get('authorization') ?? 'anonymous';
      return new Response(user, {
        headers: { 'Cache-Control': 'private, no-store', 'Set-Cookie': 'session=' + user },
      });
    });
    for (const user of ['first', 'second', 'anonymous', 'first']) {
      const request = user === 'anonymous' ? url : new Request(url, { headers: { authorization: user } });
      const response = await expectResponse(cachedFetch(request), user);
      assert.equal(response.headers.get('set-cookie'), 'session=' + user);
    }
    assert.equal(entries.size, 0);
    assert.equal(requests.length, 4);
  });

  for (const header of ['Authorization', 'Cookie', 'X-Tenant']) {
    test('public variants stay isolated by ' + header + ' on Request and init', async t => {
      const { requests } = setup(t, request => new Response(request.headers.get(header) ?? 'guest', {
        headers: { 'Cache-Control': 'public', Vary: header },
      }));
      const variant = value => new Request(url, { headers: { [header]: value } });
      await expectResponse(cachedFetch(url), 'guest');
      await expectResponse(cachedFetch(variant('a')), 'a');
      await expectResponse(cachedFetch(variant('b')), 'b');
      await expectResponse(cachedFetch(variant('a')), 'a', 'HIT');
      await expectResponse(cachedFetch(url, { headers: { [header]: 'b' } }), 'b', 'HIT');
      await expectResponse(cachedFetch(new Request(url)), 'guest', 'HIT');
      assert.equal(requests.length, 3);
    });
  }

  test('init.headers replaces inherited headers and duplicate values are not discarded', async t => {
    setup(t, request => new Response([request.headers.get('x-id'), request.headers.has('x-old')].join(':')));
    const input = new Request(url, { headers: { 'x-old': 'yes', 'X-Id': 'old' } });
    await expectResponse(cachedFetch(input, { headers: [['X-ID', 'a'], ['x-id', 'b']] }), 'a, b:false');
    await expectResponse(cachedFetch(url, { headers: { 'X-Id': 'b' } }), 'b:false');
    await expectResponse(cachedFetch(new URL(url), { headers: new Headers({ 'x-id': 'a, b' }) }), 'a, b:false', 'HIT');
  });

  test('inherited method, body and init overrides identify the actual request', async t => {
    setup(t, async request => new Response(request.method + ':' + await request.text()));
    const post = body => new Request(url, { method: 'POST', body });
    await expectResponse(cachedFetch(post('one')), 'POST:one');
    await expectResponse(cachedFetch(post('two')), 'POST:two');
    await expectResponse(cachedFetch(post('one'), { method: 'PUT' }), 'PUT:one');
    await expectResponse(cachedFetch(post('two'), { body: 'one' }), 'POST:one', 'HIT');
    await expectResponse(cachedFetch(url), 'GET:');
  });

  test('Request options are inherited, including no-store on the bypass path', async t => {
    const { entries } = setup(t, request => new Response(request.method + ':' + request.credentials));
    await expectResponse(cachedFetch(new Request(url, { credentials: 'omit' })), 'GET:omit');
    await expectResponse(cachedFetch(url), 'GET:same-origin');
    const input = new Request(url, { method: 'POST', body: 'item', cache: 'no-store' });
    await expectResponse(cachedFetch(input), 'POST:same-origin');
    await expectResponse(cachedFetch(url, { next: { revalidate: 0 } }), 'GET:same-origin');
    assert.equal(entries.size, 2);
  });

  test('binary bodies are hashed byte for byte and forwarded without text decoding', async t => {
    setup(t, async request => new Response(new Uint8Array(await request.arrayBuffer()).join(',')));
    const put = body => cachedFetch(url, { method: 'PUT', body });
    await expectResponse(put(Uint8Array.of(254)), '254');
    await expectResponse(put(Uint8Array.of(255)), '255');
    await expectResponse(put(new Blob([Uint8Array.of(128)])), '128');
    await expectResponse(put(Uint8Array.of(255).buffer), '255', 'HIT');
    const stream = new ReadableStream({ start(c) { c.enqueue(Uint8Array.of(253)); c.close(); } });
    await expectResponse(put(stream), '253');
  });

  test('multipart uploads include file bytes, not just the text fields', async t => {
    setup(t, async request => new Response(await (await request.formData()).get('file').text()));
    for (const content of ['abc', 'def']) {
      const body = new FormData();
      body.append('field', 'same');
      body.append('file', new Blob([content]), 'same.txt');
      await expectResponse(cachedFetch(url, { method: 'POST', body }), content);
    }
  });

  test('multipart requests with the same boundary differ by file bytes alone', async t => {
    setup(t, async request => new Response(await (await request.formData()).get('file').text()));
    const upload = data => new Request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'multipart/form-data; boundary=fixture' },
      body: '--fixture\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n\r\n' +
        data + '\r\n--fixture--\r\n',
    });
    await expectResponse(cachedFetch(upload('one')), 'one');
    await expectResponse(cachedFetch(upload('two')), 'two');
    await expectResponse(cachedFetch(upload('one')), 'one', 'HIT');
  });

  test('oversized uploads bypass the cache without losing the buffered prefix or tail', async t => {
    const { entries, cache } = setup(t, async request => {
      const bytes = new Uint8Array(await request.arrayBuffer());
      return new Response([bytes.length, bytes[0], bytes.at(-1)].join(':'));
    });
    const get = t.mock.method(cache, 'get');
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(2 * 1024 * 1024).fill(7));
        controller.enqueue(Uint8Array.of(8));
        controller.enqueue(Uint8Array.of(9));
        controller.close();
      },
    });
    await expectResponse(cachedFetch(url, { method: 'POST', body }), '2097154:7:9');
    assert.equal(get.mock.callCount(), 0);
    assert.equal(entries.size, 0);
  });

  test('mutating a stream chunk during lookup cannot change the forwarded body', async t => {
    const { cache } = setup(t, async request => new Response(await request.text()));
    const chunk = Uint8Array.of(97);
    const body = new ReadableStream({ start(c) { c.enqueue(chunk); c.close(); } });
    const get = cache.get;
    cache.get = key => { chunk[0] = 98; return get(key); };
    await expectResponse(cachedFetch(url, { method: 'POST', body }), 'a');
    await expectResponse(cachedFetch(url, { method: 'POST', body: Uint8Array.of(97) }), 'a', 'HIT');
  });

  test('aborting a pending body read stops the request before lookup or fetch', { timeout: 2000 }, async t => {
    const { requests } = setup(t, () => new Response('unexpected'));
    const controller = new AbortController();
    const body = new ReadableStream({ start(c) { c.enqueue(Uint8Array.of(1)); } });
    const result = cachedFetch(url, { method: 'POST', body, signal: controller.signal });
    controller.abort();
    await assert.rejects(result, { name: 'AbortError' });
    assert.equal(requests.length, 0);
  });

  test('an abort during lookup prevents a cache hit', async t => {
    const { cache, requests } = setup(t, () => new Response('cached'));
    await expectResponse(cachedFetch(url), 'cached');
    const controller = new AbortController();
    const get = cache.get;
    cache.get = key => { controller.abort(); return get(key); };
    await assert.rejects(cachedFetch(url, { signal: controller.signal }), { name: 'AbortError' });
    assert.equal(requests.length, 1);
  });

  test('a malformed stream cannot hit a cached empty body', async t => {
    setup(t, async request => new Response(String((await request.arrayBuffer()).byteLength)));
    const send = body => cachedFetch(url, { method: 'POST', body });
    await expectResponse(send(new Uint8Array()), '0');
    const invalid = new ReadableStream({
      start(controller) { controller.enqueue('not a byte chunk'); controller.close(); },
    });
    await assert.rejects(send(invalid), TypeError);
  });

  test('a cached bodyless PUT does not repeat the origin request', async t => {
    const { requests } = setup(t, () => new Response(null, { status: 204 }));
    const put = () => cachedFetch(new Request(url, { method: 'PUT', body: 'value' }));
    await expectResponse(put(), '');
    const hit = await expectResponse(put(), '', 'HIT');
    assert.equal(hit.status, 204);
    assert.equal(hit.body, null);
    assert.equal(requests.length, 1);
  });

  test('URL-encoded fields with delimiters retain their boundaries', async t => {
    setup(t, async request => new Response(await request.text()));
    const post = data => cachedFetch(url, { method: 'POST', body: new URLSearchParams(data) });
    await expectResponse(post({ a: '1,b=2' }), 'a=1%2Cb%3D2');
    await expectResponse(post({ a: '1', b: '2' }), 'a=1&b=2');
  });

  for (const headers of [
    { 'Cache-Control': 'max-age=300, No-StOrE' },
    { 'Cache-Control': 'PrIvAtE="X-User", max-age=30' },
    { 'Cache-Control': 'no-cache' },
    { 'Cache-Control': 'public, max-age=0' },
    { 'Cache-Control': 'public, s-maxage="0"' },
    { 'Cache-Control': 'must-revalidate' },
    { 'Cache-Control': 'proxy-revalidate' },
    { 'Set-Cookie': 'session=original' },
    { Vary: 'Accept, *' },
    { Vary: 'TraceParent' },
    { Vary: 'Accept, TraceState' },
  ]) {
    test('even force-cache cannot store ' + JSON.stringify(headers), async t => {
      const { entries } = setup(t, (_, n) => new Response(String(n), { headers }));
      await expectResponse(cachedFetch(url, { cache: 'force-cache' }), '1');
      await expectResponse(cachedFetch(url, { cache: 'force-cache' }), '2');
      assert.equal(entries.size, 0);
    });
  }

  test('credentialed requests require explicit public caching permission', async t => {
    const { entries } = setup(t, (_, n) => new Response(String(n)));
    for (const name of ['Authorization', 'Cookie']) {
      await cachedFetch(new Request(url, { headers: { [name]: 'identity' } }));
    }
    assert.equal(entries.size, 0);
  });

  test('request no-store and no-cache directives prevent reuse even with force-cache', async t => {
    const { entries } = setup(t, (_, n) => new Response(String(n)));
    for (const control of ['no-store', 'max-age=60, NO-CACHE']) {
      await cachedFetch(url, { cache: 'force-cache', headers: { 'Cache-Control': control } });
    }
    assert.equal(entries.size, 0);
  });

  test('a quoted extension is not permission to cache credentials', async t => {
    const { entries } = setup(t, () => new Response('user', {
      headers: { 'cache-control': 'custom="one, public, two"' },
    }));
    await cachedFetch(url, { headers: { Authorization: 'identity' } });
    assert.equal(entries.size, 0);
  });

  test('old v1 entries are unreachable and the SDK retains the full new digest', async t => {
    const { entries } = setup(t, () => new Response('fresh'));
    // v0.10.0 key for an otherwise plain GET, potentially seeded by a Request.
    await getCache().set('0c8a9afa62117b6cf7ad9fbcb90c4cdaa995143b77a5e2114f38792b378b4a61', {
      data: 'legacy', status: 200, headers: {}, timestamp: Date.now(),
    });
    await expectResponse(cachedFetch('https://origin.invalid/old'), 'fresh');
    assert.equal(entries.size, 2);
    assert.match([...entries.keys()][1], /[a-f0-9]{64}$/);
  });

  test('ordinary tracing changes do not fragment the cache, but custom prefixes do', async t => {
    setup(t, (_, n) => new Response(String(n)));
    const read = (trace, prefix) => cachedFetch(url, {
      headers: { traceparent: trace, tracestate: trace },
      next: { fetchCacheKeyPrefix: prefix },
    });
    await expectResponse(read('a', 'one'), '1');
    await expectResponse(read('b', 'one'), '1', 'HIT');
    await expectResponse(read('a', 'two'), '2');
  });

  test('a cached response with forbidden headers is never replayed', async t => {
    const { entries } = setup(t, (_, n) => new Response(String(n)));
    await expectResponse(cachedFetch(url), '1');
    const [entry] = entries.values();
    entry.headers['Set-Cookie'] = 'session=stale';
    const response = await expectResponse(cachedFetch(url), '2');
    assert.equal(response.headers.has('set-cookie'), false);
  });

  for (const headers of [{ 'Cache-Control': 'private' }, { 'Set-Cookie': 'session=fresh' }, { Vary: '*' }]) {
    test('SWR evicts a stale entry when refresh returns ' + JSON.stringify(headers), async t => {
      const { entries, pending } = setup(t, async (request, n) => new Response(await request.text() + n, {
        headers: n === 2 ? headers : {},
      }));
      const read = () => cachedFetch(new Request(url, { method: 'POST', body: 'query' }), { next: { revalidate: 60 } });
      await expectResponse(read(), 'query1');
      const [entry] = entries.values();
      entry.revalidateAfter = 1;
      await expectResponse(read(), 'query1', 'STALE');
      await Promise.all(pending);
      assert.equal(entries.size, 0);
      await expectResponse(read(), 'query3');
    });
  }

  for (const status of [401, 403]) {
    test('SWR retires stale data when the origin denies access with ' + status, async t => {
      const { entries, pending } = setup(t, (_, n) => n === 1
        ? new Response('allowed') : new Response('denied', { status }));
      const read = () => cachedFetch(url, { headers: { 'X-Tenant': 'a' } });
      await expectResponse(read(), 'allowed');
      const [entry] = entries.values();
      entry.revalidateAfter = 1;
      await expectResponse(read(), 'allowed', 'STALE');
      await Promise.all(pending);
      await expectResponse(read(), 'denied');
    });
  }

  test('an origin error is not retried as a cache error with a consumed body', async t => {
    const { requests } = setup(t, async request => {
      await request.text();
      throw new Error('origin failed');
    });
    await assert.rejects(cachedFetch(url, { method: 'POST', body: 'once' }), /origin failed/);
    assert.equal(requests.length, 1);
  });

  test('a failed cache lookup falls through with the correct body exactly once', async t => {
    const { cache, requests } = setup(t, async request => new Response(await request.text()));
    cache.get = async () => { throw new Error('cache offline'); };
    t.mock.method(console, 'error', () => {});
    await expectResponse(cachedFetch(new Request(url, { method: 'PUT', body: 'payload' })), 'payload');
    assert.equal(requests.length, 1);
  });

  test('a throwing waitUntil does not start a second refresh', async t => {
    const { runtime, entries, pending, requests } = setup(t, (_, n) => new Response(String(n)));
    runtime.waitUntil = task => {
      pending.push(task);
      throw new Error('unavailable');
    };
    await expectResponse(cachedFetch(url), '1');
    const [entry] = entries.values();
    entry.revalidateAfter = 1;
    await expectResponse(cachedFetch(url), '1', 'STALE');
    await Promise.all(pending);
    assert.equal(requests.length, 2);
    await expectResponse(cachedFetch(url), '2', 'HIT');
  });

  for (const revalidate of [undefined, false, 2]) {
    test('explicit expiry with revalidate=' + revalidate, async t => {
      const { entries, cache } = setup(t, (_, n) => new Response(String(n)));
      const set = t.mock.method(cache, 'set');
      const read = () => cachedFetch(url, { next: { expires: 5, revalidate } });
      await expectResponse(read(), '1');
      const [entry] = entries.values();
      assert.equal(entry.expiresAt - entry.timestamp, 5000);
      assert.equal(set.mock.calls[0].arguments[2].ttl, 5);
      entry.expiresAt = Date.now();
      await expectResponse(read(), '2');
    });
  }

  test('fractional expiry rounds up only for the backend TTL', async t => {
    const { cache, entries } = setup(t, () => new Response('short'));
    const set = t.mock.method(cache, 'set');
    await expectResponse(cachedFetch(url, { next: { expires: 0.5 } }), 'short');
    const [entry] = entries.values();
    assert.equal(entry.expiresAt - entry.timestamp, 500);
    assert.equal(set.mock.calls[0].arguments[2].ttl, 1);
  });

  test('policy and tag sets partition entries; equivalent tag sets share', async t => {
    const { cache } = setup(t, (_, n) => new Response(String(n)));
    const set = t.mock.method(cache, 'set');
    const read = next => cachedFetch(url, { next });
    await expectResponse(read({}), '1');
    await expectResponse(read({ revalidate: 5 }), '2');
    await expectResponse(read({ revalidate: 5, expires: 30 }), '3');
    const tags = ['b', 'a', 'a'];
    const response = read({ tags });
    tags.push('changed');
    await expectResponse(response, '4');
    assert.deepEqual(set.mock.calls[3].arguments[2].tags, ['a', 'b']);
    await expectResponse(read({ tags: ['a', 'b'] }), '4', 'HIT');
    await expectResponse(read({ tags: ['a'] }), '5');
  });

  test('invalid lifetimes bypass storage rather than extending expiry', async t => {
    const { entries } = setup(t, () => new Response('fresh'));
    for (const next of [{ expires: 0 }, { revalidate: 10, expires: 5 }, { revalidate: Infinity }]) {
      await expectResponse(cachedFetch(url, { next }), 'fresh');
    }
    assert.equal(entries.size, 0);
  });

  test('text replay preserves non-UTF8 bytes', async t => {
    const bytes = Uint8Array.of(0xe9, 0xff);
    setup(t, () => new Response(bytes, { headers: { 'content-type': 'text/plain;charset=iso-8859-1' } }));
    for (const status of ['MISS', 'HIT']) {
      const response = await cachedFetch(url);
      assert.equal(response.headers.get('x-cache-status'), status);
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
    }
  });

  test('a miss streams before EOF and only commits a complete body', { timeout: 2000 }, async t => {
    let source;
    const { entries } = setup(t, () => new Response(new ReadableStream({
      start(c) { source = c; c.enqueue(Uint8Array.of(65)); },
    })));
    const reader = (await cachedFetch(url)).body.getReader();
    assert.deepEqual((await reader.read()).value, Uint8Array.of(65));
    assert.equal(entries.size, 0);
    source.enqueue(Uint8Array.of(66));
    source.close();
    assert.deepEqual((await reader.read()).value, Uint8Array.of(66));
    assert.equal((await reader.read()).done, true);
    await expectResponse(cachedFetch(url), 'AB', 'HIT');
  });

  test('cancelled streams never commit a partial response', { timeout: 2000 }, async t => {
    const { entries } = setup(t, () => new Response(new ReadableStream({
      start(c) { c.enqueue(Uint8Array.of(1)); },
    })));
    const reader = (await cachedFetch(url)).body.getReader();
    await reader.read();
    await reader.cancel();
    assert.equal(entries.size, 0);
  });

  test('oversized chunked responses still deliver the entire body without storage', async t => {
    const { entries } = setup(t, () => new Response(new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(1024 * 1024));
        c.enqueue(new Uint8Array(1024 * 1024));
        c.enqueue(Uint8Array.of(9));
        c.close();
      },
    })));
    const bytes = new Uint8Array(await (await cachedFetch(url)).arrayBuffer());
    assert.equal(bytes.length, 2 * 1024 * 1024 + 1);
    assert.equal(bytes.at(-1), 9);
    assert.equal(entries.size, 0);
  });

  test('encoded entry limit includes metadata, not just raw bytes', async t => {
    const { entries } = setup(t, () => new Response(new Uint8Array(1536 * 1024)));
    const response = await cachedFetch(url);
    assert.equal((await response.arrayBuffer()).byteLength, 1536 * 1024);
    assert.equal(entries.size, 0);
  });

  test('a failed cache write does not disrupt delivery or retry the origin', async t => {
    const { requests, cache, pending } = setup(t, () => new Response('complete'));
    t.mock.method(console, 'error', () => {});
    cache.set = async () => { throw new Error('offline'); };
    await expectResponse(cachedFetch(url), 'complete');
    await Promise.all(pending);
    assert.equal(requests.length, 1);
  });

  test('a pending cache write cannot delay the last byte', { timeout: 2000 }, async t => {
    const { cache, pending } = setup(t, () => new Response('body'));
    let resolve;
    cache.set = () => new Promise(done => { resolve = done; });
    await expectResponse(cachedFetch(url), 'body');
    resolve();
    await Promise.all(pending);
  });

  test('an oversized refresh stops reading and drops the obsolete entry', { timeout: 2000 }, async t => {
    let cancelled = false;
    const { entries, pending } = setup(t, (_, n) => n === 1
      ? new Response('old') : new Response(new ReadableStream({
        start(c) { c.enqueue(new Uint8Array(2 * 1024 * 1024)); },
        cancel() { cancelled = true; },
      })));
    await expectResponse(cachedFetch(url), 'old');
    const [entry] = entries.values();
    entry.revalidateAfter = 1;
    await expectResponse(cachedFetch(url), 'old', 'STALE');
    await Promise.all(pending);
    assert.equal(entries.size, 0);
    assert.equal(cancelled, true);
  });

  test('a failed origin stream does not commit a partial body or retry', async t => {
    const { entries, requests } = setup(t, () => new Response(new ReadableStream({
      start(c) { c.enqueue(Uint8Array.of(1)); },
      pull(c) { c.error(new Error('stream failed')); },
    })));
    await assert.rejects((await cachedFetch(url)).text(), /stream failed/);
    assert.equal(entries.size, 0);
    assert.equal(requests.length, 1);
  });

  test('concurrent stale reads schedule one refresh and release the key after failure', async t => {
    let reject;
    const { entries, pending, requests } = setup(t, (_, n) => n === 2
      ? new Promise((_, fail) => { reject = fail; }) : new Response(String(n)));
    t.mock.method(console, 'error', () => {});
    await expectResponse(cachedFetch(url), '1');
    const [entry] = entries.values();
    entry.revalidateAfter = 1;
    await Promise.all([1, 2, 3].map(() => expectResponse(cachedFetch(url), '1', 'STALE')));
    assert.equal(requests.length, 2);
    reject(new Error('offline'));
    await Promise.all(pending);
    await expectResponse(cachedFetch(url), '1', 'STALE');
    await Promise.all(pending);
    await expectResponse(cachedFetch(url), '3', 'HIT');
  });
}
