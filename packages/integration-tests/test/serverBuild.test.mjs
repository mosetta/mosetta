// Server-action modules build into self-contained PRIVATE monoliths at
// private/modules/<full-id>/ — one ESM per module, everything bundled (external: []), Web API only,
// kept OUT of the public client distributive.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { build } from '../../build/src/build.mjs';
import { discoverServerModulesIn } from '../../build/src/discovery.mjs';
import { MemoryFileSystem } from '../../build/src/memoryFileSystem.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'serverbuild');

describe('server build (private monoliths)', () => {
  let state = null;

  beforeAll(async () => {
    state = await build(root, { ...nodeBinding, log: () => {} });
  }, 120_000);

  it('builds greet.server.ts into a self-contained private monolith exporting `module`', () => {
    const full = '_ns_spike_t_server_n_greet_v_0_0_1';
    const code = state.fs.get(`private/modules/${full}/${full}.js`);

    expect(code, 'server monolith emitted at private/modules/<full-id>/').toBeTruthy();
    expect(state.fs.get(`public/modules/${full}/${full}.js`), 'server module is NOT emitted as a public client artifact').toBeFalsy();
    expect(/export\s*\{[^}]*\bdefault\b|export default/.test(code), 'monolith DEFAULT-exports its aspect').toBe(true);
    expect(code.includes('services'), 'monolith carries services').toBe(true);
    expect(code.includes('hello'), 'relative dep (GREETING) is bundled in').toBe(true);
    expect(/^\s*import\s/m.test(code), 'monolith is self-contained (no leftover import statements)').toBe(false);
  });

  it('a PUBLIC module (signup.public.ts) is a server module whose descriptor says so; the others say nothing', () => {
    const full = '_ns_spike_t_server_n_signup_v_0_0_1';
    expect(state.fs.get(`private/modules/${full}/${full}.js`), 'built like any server module').toBeTruthy();
    expect(state.fs.get(`public/modules/${full}/${full}.js`)).toBeFalsy();
    const catalog = JSON.parse(state.fs.get('private/modules.json'));
    const signup = catalog.find((d) => d.id === full);
    expect(signup.reference).toEqual({ namespace: 'spike', name: 'signup', type: 'server', version: '0.0.1' });
    expect(signup.public).toBe(true);
    expect(JSON.parse(state.fs.get(`private/modules/${full}/${full}.json`)).public).toBe(true);
    expect(catalog.find((d) => d.id === '_ns_spike_t_server_n_greet_v_0_0_1').public, 'editors only').toBeUndefined();
  });

  it('one server module cannot be both editors\' and public', () => {
    const fileSystem = new MemoryFileSystem();
    const code = new TextEncoder().encode('export default { services: [] };');
    fileSystem.set('/app/modules/greet/greet.server.ts', code);
    fileSystem.set('/app/modules/greet/greet.public.ts', code);
    expect(() => discoverServerModulesIn(fileSystem, { dir: '/app', namespace: 'spike', version: '0.0.1' })).toThrow(/greet is both greet\.(server|public)\.ts and greet\.(server|public)\.ts/);
  });
});
