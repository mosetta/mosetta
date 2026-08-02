// The CLI builds the ROUTER FACET and the shell-isolate entry.
//  - no modules/router/router.router.ts → the DEFAULT composition is generated (both framework
//    strategies) under the app's CANONICAL router identity;
//  - the facet present → override-by-authoring: the coder's composition builds under the SAME id;
//  - router monoliths ship to provider-private modules/<full-id>/ (unified layout), the
//    canonical one doubles as the well-known defaultRouter.js alias (naming-free runner policy).
// The built artifacts are also exercised behaviorally (they are real module.fetch monoliths).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { build } from '../../build/src/build.mjs';
import { freePort } from './harness/freePort.mjs';
import { startStaticProvider } from './harness/staticProvider.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

function importCode(code) {
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

// private-zone artifacts carry a co-located sourceMappingURL naming THEIR OWN basename — strip it
// when comparing the canonical full-id artifact with its default.js alias (same code)
function noMap(code) {
  return code.replace(/\n?\/\/# sourceMappingURL=\S*\s*$/, '');
}

describe('CLI router/shell build + delivery', () => {
  let plain = null;
  let routerJs = '';
  let withApp = null;

  beforeAll(async () => {
    plain = await build(path.join(here, 'fixtures', 'serverbuild'), { ...nodeBinding, log: () => {} });
    routerJs = plain.fs.get('private/defaultRouter.js');
  }, 120_000);

  it('generates the canonical default router (full-id + default.js alias); no shell artifact', () => {
    // default composition (fixture WITHOUT a router facet)
    expect(routerJs, 'canonical router emitted at the well-known defaultRouter.js alias').toBeTruthy();
    expect(noMap(plain.fs.get('private/modules/_ns_spike_t_router_n_router_v_0_0_1/_ns_spike_t_router_n_router_v_0_0_1.js')),
      'the generated default carries the app\'s CANONICAL module identity (same code as the alias)').toBe(noMap(routerJs));
    expect(routerJs.includes('ROUTER_STRATEGIES_TOKEN'), 'routing aspect (defineRouterModule) bundled in').toBeTruthy();
    expect(routerJs.includes('/api/server-action/'), 'ServerActionStrategy in the default composition').toBeTruthy();
    expect(routerJs.includes('shell:preview'), 'PageRenderStrategy in the default composition').toBeTruthy();
    expect(/^\s*import\s/m.test(routerJs), 'self-contained (no leftover imports)').toBe(false);
    expect(/from\s*['"]node:|require\(\s*['"]node:/.test(routerJs), 'Web API only').toBe(false);
    expect(routerJs.includes('ZodError'), 'router monolith stays zod-free (verdict schema is runner-side)').toBe(false);

    expect(plain.fs.get('private/shell-isolate.js'), 'no framework shell artifact anymore (shell = ssr module)').toBeFalsy();
    expect([...plain.fs.files.keys()].some((k) => k.includes('_t_ssr_')),
      'no app modules in this fixture → no ssr artifacts').toBe(false);
  });

  it('answers verdicts from the built default router (sa route, bad previewToken)', async () => {
    // the BUILT default artifact actually routes (no network needed for these paths)
    const { default: router } = await importCode(routerJs);
    const env = { PROVIDER_ORIGIN: 'http://prov:4321/' };

    const sa = await (await router.fetch(
      new Request('http://render:3000/api/server-action/_ns_spike_t_server_n_greet_v_0_0_1/act'), env,
    )).json();
    expect(sa.v).toBe(1);
    expect(sa.isolate.modules['module.js'])
      .toEqual({ store: 'provider-private', path: 'modules/_ns_spike_t_server_n_greet_v_0_0_1/_ns_spike_t_server_n_greet_v_0_0_1.js' });

    // hostile preview token → 400 respond-verdict, no provider roundtrip needed
    const bad = await (await router.fetch(new Request('http://render:3000/x?previewToken=..%2Fevil'), env)).json();
    expect(bad.respond.status).toBe(400);
  });

  it('overrides by authoring: custom strategy composed before framework defaults (canonical id + alias)', async () => {
    // override-by-authoring: modules/router/router.router.ts takes the canonical identity
    const custom = await build(path.join(here, 'fixtures', 'routerbuild'), { ...nodeBinding, log: () => {} });
    const code = custom.fs.get('private/modules/_ns_rb_t_router_n_router_v_0_0_1/_ns_rb_t_router_n_router_v_0_0_1.js');
    expect(code && code.includes('X_CUSTOM_STRATEGY'), 'authored facet built under the canonical full-id').toBeTruthy();
    expect(noMap(custom.fs.get('private/defaultRouter.js')), 'the alias points at the authored facet').toBe(noMap(code));

    const { default: router } = await importCode(code);
    const res = await router.fetch(new Request('http://render:3000/teapot'), { PROVIDER_ORIGIN: 'http://p/' });
    const verdict = await res.json();
    expect(verdict.respond.status, 'custom strategy walks first (orderIndex 10)').toBe(418);
    expect(verdict.respond.body).toBe('X_CUSTOM_STRATEGY');
  });

  it('emits an ssr monolith per app module (default grain)', async () => {
    // ssr facet emission: an app module gets its ssr monolith (default grain)
    withApp = await build(path.join(here, 'fixtures', 'renderapp'), { ...nodeBinding, log: () => {} });
    const ssrJs = withApp.fs.get('private/modules/_ns_renderfx_t_ssr_n_main_v_0_0_1/_ns_renderfx_t_ssr_n_main_v_0_0_1.js');
    expect(ssrJs, 'ssr facet emitted per APP module at private/modules/<full-id>/').toBeTruthy();
    expect(ssrJs.includes('__distrojsPreview') && ssrJs.includes('pageContent'),
      'the ssr monolith carries the shell (createElement twin of the old ShellRenderer)').toBe(true);
    expect(/export\s*\{[^}]*\bdefault\b|export default/.test(ssrJs), 'universal-glue convention (DEFAULT export)').toBeTruthy();
  });

  it('carries the full graph in the modules.json catalog (modules and dependencies)', () => {
    // graph from the unified catalog: modules AND deps, transitive edges present
    const graph = Object.fromEntries(JSON.parse(withApp.fs.get('public/modules.json')).map((e) => [e.id, e.dependencies ?? []]));
    const appId = Object.keys(graph).find((id) => id.includes('_t_component_'));
    expect(appId && Array.isArray(graph[appId]) && graph[appId].length, 'app module has graph edges').toBeTruthy();
    const depOfDep = graph[appId].find((d) => Array.isArray(graph[d]) && graph[d].length);
    expect(depOfDep, 'a dependency of the app module has its OWN edges (deps of deps covered)').toBeTruthy();
  });

  it('delivers the router on provider-private; content channel is data-only', async () => {
    // delivery: the router is a provider-private artifact; the content channel
    // serves only DATA (config.json from disk — absent here → 404, the default-policy signal)
    const provider = await startStaticProvider({ ...nodeBinding, root: path.join(here, 'fixtures', 'serverbuild'), port: await freePort() });
    try {
      const router = await fetch(`${provider.origin}/private/defaultRouter.js`);
      expect(router.status).toBe(200);
      expect((await router.text()).includes('ROUTER_STRATEGIES_TOKEN'), 'canonical router served from provider-private').toBeTruthy();
      expect((await fetch(`${provider.origin}/__distrojs__/content/router.js`)).status,
        'no router on the content channel — the zone carries DATA only (provider code decides between 400 and 404)').not.toBe(200);
      expect((await fetch(`${provider.origin}/__distrojs__/content/config.json`)).status,
        'no authored config.json → 404 (the runner falls back to the canonical default)').toBe(404);
    } finally {
      provider.watcher.close();
      provider.server.close();
    }
  });
});
