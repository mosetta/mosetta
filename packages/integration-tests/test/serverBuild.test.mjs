// Server-action modules build into self-contained PRIVATE monoliths at
// private/modules/<full-id>/ — one ESM per module, everything bundled (external: []), Web API only,
// kept OUT of the public client distributive.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { build } from '../../build/src/build.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'serverbuild');

describe('server build (private monoliths)', () => {
  let state = null;

  beforeAll(async () => {
    state = await build(root, { ...nodeBinding, log: () => {} });
  }, COLD_BUILD_TIMEOUT);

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
});
