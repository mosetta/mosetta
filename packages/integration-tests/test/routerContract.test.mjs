// The @distrojs/router contract. The runner's embedded UNIVERSAL GLUE composes
// with a coder's defineRouterModule({services}) monolith and answers EVERY request with a JSON
// verdict ({v, isolate} | {v, respond}); the runner-side zod schema accepts exactly those and
// nothing else. Run in plain node — everything is platform-neutral Web API, no workerd needed.
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { beforeAll, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const routerPkg = path.resolve(here, '..', '..', 'router');

async function bundle(entry, aliasModuleJs, stdinContents) {
  const plugins = aliasModuleJs
    ? [{
        name: 'coder-module',
        setup(b) {
          b.onResolve({ filter: /^\.\/module\.js$/ }, () => ({ path: aliasModuleJs }));
        },
      }]
    : [];
  const result = await esbuild.build({
    ...(stdinContents
      ? { stdin: { contents: stdinContents, resolveDir: here, sourcefile: 'glue.js', loader: 'js' } }
      : { entryPoints: [entry] }),
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    write: false,
    plugins,
    logLevel: 'silent',
    tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
  });
  return result.outputFiles[0].text;
}

const importCode = (code) =>
  import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);

describe('@distrojs/router contract', () => {
  const ENV = { PROVIDER_ORIGIN: 'http://prov:4321/' };

  let parseWireVerdict = null;
  let VerdictValidationError = null;
  let UNIVERSAL_GLUE_SOURCE = null;
  let glueCode = '';
  let glue = null;

  const call = async (pathname) => {
    const res = await glue.fetch(new Request(`http://render:3000${pathname}`), ENV);
    return { status: res.status, body: await res.json() };
  };

  beforeAll(async () => {
    // runner-side core: schema + the universal glue source
    const core = await importCode(await bundle(path.join(routerPkg, 'src', 'core', 'core.ts')));
    ({ parseWireVerdict, VerdictValidationError, UNIVERSAL_GLUE_SOURCE } = core);
    // compose the glue with the fixture router module (what the runner does via Worker Loader)
    glueCode = await bundle(null, path.join(here, 'fixtures', 'routercontract', 'modules', 'router', 'router.router.ts'), UNIVERSAL_GLUE_SOURCE);
    glue = (await importCode(glueCode)).default;
  }, 120_000);

  it('keeps the universal glue pure transport (no DI, no zod, Web API only)', () => {
    // the universal glue is PURE TRANSPORT — the routing aspect (DI, strategy walk, verdict
    // stamping) bundles into the coder monolith; the glue only adapts the export and guards the boundary
    expect(/node:/.test(UNIVERSAL_GLUE_SOURCE), 'glue has NO node: builtins').toBe(false);
    expect(UNIVERSAL_GLUE_SOURCE.includes('Zod'), 'zod is NOT in the glue (runner-only)').toBe(false);
    expect(
      !UNIVERSAL_GLUE_SOURCE.includes('DiContainer') && !UNIVERSAL_GLUE_SOURCE.includes('registerServices'),
      'DI is NOT in the glue — the container is the monolith\'s own copy',
    ).toBe(true);
  });

  it('answers an unmatched request with a valid 404 respond-verdict', async () => {
    expect(glueCode.includes('ZodError'), 'zod is not in the composed router isolate either').toBe(false);
    // no strategy matched → 404 respond-verdict (still HTTP 200: the verdict IS the payload)
    const { status, body } = await call('/none');
    expect(status, 'verdict responses are HTTP 200').toBe(200);
    expect(body.v, 'glue stamps the protocol version').toBe(1);
    expect(body.respond.status, 'unmatched → 404 respond-verdict').toBe(404);
    parseWireVerdict(body);
  });

  it('lets the first non-null verdict win by ascending orderIndex', async () => {
    // strategies walk by ascending orderIndex — registration order deliberately contradicts it
    const { body } = await call('/race');
    expect(body.respond.body, 'smaller orderIndex wins despite later registration').toBe('early');
  });

  it('produces a valid isolate-verdict via DI construction + services injection + context', async () => {
    // isolate-verdict: DI-constructed strategy (with an injected service from the same bag) + context
    const { body } = await call('/api/_ns_shop_t_server_n_cart_v_1_2_0');
    const verdict = parseWireVerdict(body);
    expect(verdict.isolate.cacheId).toBe('sa:_ns_shop_t_server_n_cart_v_1_2_0');
    expect(
      verdict.isolate.modules['module.js'],
      'store-qualified ref, store-relative path',
    ).toEqual({ store: 'provider-private', path: 'modules/_ns_shop_t_server_n_cart_v_1_2_0/_ns_shop_t_server_n_cart_v_1_2_0.js' });
    expect(verdict.isolate.data.PROVIDER_ORIGIN, 'context carries the provider origin').toBe('http://prov:4321/');
    expect(verdict.isolate.data.GREETING, 'strategy was DI-constructed with the injected service').toBe('hello');
  });

  it('maps a strategy crash to 500 ROUTER_FAILED, rejected by the verdict schema', async () => {
    // crashing strategy → HTTP 500 error JSON (runner maps any non-verdict to 502)
    const { status, body } = await call('/boom');
    expect(status).toBe(500);
    expect(body.error.code).toBe('ROUTER_FAILED');
    expect(body.error.message.includes('strategy exploded'), 'raw failure reason surfaces').toBe(true);
    assert.throws(() => parseWireVerdict(body), VerdictValidationError, 'error payload is NOT a valid verdict');
  });

  it('fails an undecorated strategy loudly, not silently', async () => {
    const nakedCode = await bundle(null, path.join(here, 'fixtures', 'routercontract', 'routerUndecorated.ts'), UNIVERSAL_GLUE_SOURCE);
    const naked = (await importCode(nakedCode)).default;
    const res = await naked.fetch(new Request('http://render:3000/x'), ENV);
    expect(res.status).toBe(500);
    const body = await res.json();
    // di's registerServices rejects the undecorated class up front, naming it
    expect(body.error.message.includes('NakedStrategy'), 'names the offending class').toBe(true);
  });

  it('answers 500 from the transport guard for a monolith without a usable fetch', async () => {
    const brokenCode = await bundle(null, path.join(here, 'fixtures', 'routercontract', 'routerBroken.ts'), UNIVERSAL_GLUE_SOURCE);
    const broken = (await importCode(brokenCode)).default;
    const res = await broken.fetch(new Request('http://render:3000/x'), ENV);
    expect(res.status).toBe(500);
    expect((await res.json()).error.code).toBe('ISOLATE_FAILED');
  });

  it('rejects malformed/hostile verdict shapes (schema negatives)', () => {
    // schema negatives: the runner accepts exactly the wire contract
    const ref = (over) => ({ store: 'provider-private', path: 'modules/x/x.js', ...over });
    const iso = (over) => ({
      v: 1,
      isolate: { cacheId: 'x', modules: { 'module.js': ref({}) }, ...over },
    });
    assert.throws(() => parseWireVerdict(iso({ modules: { 'module.js': ref({ path: 'https://evil.com/x.js' }) } })),
      VerdictValidationError, 'absolute URL rejected');
    assert.throws(() => parseWireVerdict(iso({ modules: { 'module.js': ref({ path: '/private/x.js' }) } })),
      VerdictValidationError, 'leading-slash path rejected');
    assert.throws(() => parseWireVerdict({ v: 1, isolate: { cacheId: 'x' } }),
      VerdictValidationError, 'missing modules rejected');
    assert.throws(() => parseWireVerdict(iso({ modules: { 'other.js': ref({}) } })),
      VerdictValidationError, "map without the reserved 'module.js' entry rejected");
    assert.throws(() => parseWireVerdict(iso({ modules: { 'module.js': ref({}), 'index.js': ref({}) } })),
      VerdictValidationError, "'index.js' is reserved for the runner's universal glue");
    assert.throws(() => parseWireVerdict(iso({ modules: { 'module.js': ref({ store: 'evil-store' }) } })),
      VerdictValidationError, 'unknown store name rejected');
    assert.throws(() => parseWireVerdict(iso({ modules: { 'module.js': { store: 'content-private', provider: 'http://x/', path: 'router.js' } } })),
      VerdictValidationError, 'provider on a content store rejected');
    assert.throws(() => parseWireVerdict(iso({ modules: { 'module.js': ref({ url: 'http://x/' }) } })),
      VerdictValidationError, 'unknown ref fields rejected (strict protocol surface)');
    assert.throws(() => parseWireVerdict(iso({ main: 'index.js' })),
      VerdictValidationError, 'unknown isolate fields rejected (strict protocol surface)');
    assert.throws(() => parseWireVerdict({ ...iso({}), v: 2 }),
      VerdictValidationError, 'unknown protocol version rejected');
    assert.throws(() => parseWireVerdict({ v: 1, respond: { status: 99 } }),
      VerdictValidationError, 'non-HTTP status rejected');
    assert.throws(() => parseWireVerdict({ v: 1, respond: { status: 200, extra: true } }),
      VerdictValidationError, 'unknown fields rejected (strict protocol surface)');
    assert.throws(() => parseWireVerdict({ v: 1, isolate: iso({}).isolate, respond: { status: 200 } }),
      VerdictValidationError, 'isolate+respond hybrid rejected');
  });
});
