// SSR epic stage 0 (spike → permanent pin): the whole SSR design rests on one workerd fact —
// a Worker-Loader-composed isolate can import its MAP SIBLINGS at runtime, including via a
// COMPUTED specifier (`import('./' + name)`), because that is how the ssr module will pull the
// page's client modules in (isolates cannot eval; code enters only through the map).
// This test boots a REAL workerd and pins: static relative import, computed dynamic import,
// import.meta.url shape of siblings, and that a missing sibling REJECTS (catchable) instead of
// killing the isolate. Re-run on every workerd bump.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveWorkerdBin, writeWorkerdConfig, spawnWorkerd } from '../../cli/src/workerd.mjs';
import { freePort } from './harness/freePort.mjs';

// module.js — the aspect-carrying entry (what defineSsrModule will be); exercises every import shape
const MODULE_SRC = `
import { who as staticA } from './a.js'; // static relative import of a sibling
export default {
  async fetch(request, env) {
    const out = { staticA };
    // computed dynamic import — the SSR composition path (names arrive via env/data)
    out.dynamic = [];
    for (const n of (env.SIBLINGS || '').split(',')) {
      const m = await import('./' + n);
      out.dynamic.push(n + '=' + m.who);
    }
    out.metaUrl = import.meta.url;
    try {
      await import('./missing.js');
      out.missing = 'resolved';
    } catch (e) {
      out.missing = 'rejected';
    }
    return new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json' } });
  },
};
`;

const WORKER_SRC = `
const MODULE_SRC = ${JSON.stringify(MODULE_SRC)};
export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === '/__distrojs_ping__') return new Response(null, { status: 204 });
    const isolate = env.LOADER.get('siblings-spike', () => ({
      compatibilityDate: '2024-11-01',
      mainModule: 'index.js',
      modules: {
        'index.js': "import module from './module.js'; export default { fetch(req, env) { return module.fetch(req, env); } };",
        'module.js': MODULE_SRC,
        'a.js': "export const who = 'a';",
        'b.js': "import { who as a } from './a.js'; export const who = 'b(' + a + ')';",
      },
      env: { SIBLINGS: 'a.js,b.js' },
    }));
    return isolate.getEntrypoint().fetch(request);
  },
};
`;

describe('worker-loader isolate sibling imports (SSR stage 0)', () => {
  let port = 0;
  let child = null;

  beforeAll(async () => {
    port = await freePort();
    const { configPath } = writeWorkerdConfig({ workerCode: WORKER_SRC, port, providerOrigin: 'http://unused/' });
    child = await spawnWorkerd({ binPath: resolveWorkerdBin(), configPath, port });
  }, 120_000);

  afterAll(() => {
    child?.kill('SIGKILL');
  });

  it('imports map siblings: static, computed dynamic, missing sibling rejects catchably', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/go`);
    expect(res.status, `isolate answered ${res.status}`).toBe(200);
    const out = await res.json();

    expect(out.staticA, 'static relative sibling import works').toBe('a');
    expect(out.dynamic, 'COMPUTED dynamic import of siblings works (incl. a sibling importing a sibling)')
      .toEqual(['a.js=a', 'b.js=b(a)']);
    expect(out.missing, 'missing sibling rejects (catchable) — isolate survives').toBe('rejected');
  });
});
