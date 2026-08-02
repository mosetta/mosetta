// FetchServerActionExecutor contract — the error trichotomy, pinned:
//   resolve + output          = the call succeeded
//   resolve + error           = the call has an OUTCOME that is a failure (domain / HTTP / network) —
//                               errors are DATA (the UI renders them), including a raw-body snippet
//                               when the failure body is not the glue's wire format
//   reject                    = NO outcome exists: the initiator aborted its own request (only path)
// Node-only (no jsdom/react): real Response objects against a delegating global-fetch stub.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import esbuild from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));

describe('FetchServerActionExecutor contract (error trichotomy)', () => {
  const REQ = { fullId: '_ns_x_t_server_n_srv_v_1', actionName: 'do', input: { a: 1 } };

  let tmp = '';
  let impl = () => { throw new Error('fetch stub not set'); };
  const seen = [];
  let executor = null;

  function call(extra = {}) {
    return executor.executeServerAction({ request: REQ, requestHash: 'h', ...extra });
  }

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'distrojs-executor-'));

    // delegating stub INSTALLED BEFORE construction — the executor binds globalThis.fetch at that moment
    globalThis.fetch = (url, init) => {
      seen.push({ url, init });
      return impl(url, init);
    };

    const result = await esbuild.build({
      entryPoints: [path.join(here, 'harness', 'executorEntry.ts')],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      write: false,
      tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
    });
    const file = path.join(tmp, 'executor.mjs');
    fs.writeFileSync(file, result.outputFiles[0].text);

    const { FetchServerActionExecutor, JsonClientSerializer } = await import(pathToFileURL(file).href);
    executor = new FetchServerActionExecutor(new JsonClientSerializer());
  }, 120_000);

  afterAll(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('resolve+output: success through the canonical route', async () => {
    // 1) success: output parsed, canonical origin-absolute route hit
    impl = () => Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const ok = await call();
    expect(ok.output, 'success output parsed').toEqual({ ok: true });
    expect(seen.at(-1).url, 'canonical route').toBe('/api/server-action/_ns_x_t_server_n_srv_v_1/do');
  });

  it('resolve+error: wire code / html snippet / non-wire json / empty-body fallback', async () => {
    // 2) glue wire format on non-2xx: the domain code travels as data
    impl = () => Promise.resolve(new Response(JSON.stringify({ error: { code: 'BOOM', message: 'x' } }), { status: 400 }));
    expect((await call()).error.code, 'wire-format error code surfaced').toBe('BOOM');

    // 3) non-wire-format bodies → synthetic code CARRYING the raw clue (statusText is dead in HTTP/2)
    impl = () => Promise.resolve(new Response('<html><body>upstream connect error</body></html>', { status: 502, statusText: 'Bad Gateway' }));
    const html = (await call()).error;
    expect(html.code, 'synthetic code for an unparseable body').toBe('SERVER_ACTION_HTTP_502');
    expect(html.message.includes('upstream connect error'), `raw body snippet preserved (got: ${html.message})`).toBe(true);

    impl = () => Promise.resolve(new Response('{"weird":1}', { status: 500 }));
    const nonWire = (await call()).error;
    expect(nonWire.code, 'parsed-but-not-wire-format → synthetic code').toBe('SERVER_ACTION_HTTP_500');
    expect(nonWire.message.includes('"weird"'), 'non-wire JSON body still surfaced raw').toBe(true);

    impl = () => Promise.resolve(new Response('', { status: 503, statusText: 'Service Unavailable' }));
    expect((await call()).error.message, 'empty body falls back to statusText').toBe('Service Unavailable');
  });

  it('resolve+error: network failure is data, not a rejection', async () => {
    // 4) network failure: still an OUTCOME → data, never a rejection
    impl = () => Promise.reject(new TypeError('fetch failed'));
    const net = (await call()).error;
    expect(net.code, 'network failure folded into data').toBe('SERVER_ACTION_NETWORK');
    expect(net.message.includes('fetch failed'), 'network cause preserved').toBe(true);
  });

  it('reject: abort (and only abort) propagates to its initiator', async () => {
    // 5) abort: the ONLY rejection — the initiator revoked the question, there is no outcome
    // like real fetch: reject immediately on an ALREADY-aborted signal (the abort can beat the fetch
    // call itself — the executor awaits body serialization first), else reject on the abort event
    impl = (url, init) => new Promise((resolve, reject) => {
      const boom = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      if (init.signal.aborted) boom();
      else init.signal.addEventListener('abort', boom);
    });
    const controller = new AbortController();
    const pending = call({ signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, /aborted/, 'abort rejects instead of fabricating an error result');
  });
});
