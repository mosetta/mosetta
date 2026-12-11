// A server module authored against the REAL @mosetta/server-action/server
// (DI + @DiServerAction decorator + Zod) must bundle into a clean, self-contained Web-API monolith —
// NO node builtins. This is what unblocks building real server modules (the legacy framework couldn't:
// json-server-serializer pulled node:stream).
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { build } from '../../build/src/build.mjs';
import { evaluateModule } from '../../cli/src/evaluate.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'saframework');

describe('server-action framework bundling', () => {
  let state = null;

  beforeAll(async () => {
    state = await build(root, { ...nodeBinding, evaluate: evaluateModule, log: () => {} });
  }, COLD_BUILD_TIMEOUT);

  it('bundles a DI + executor-aspect server module into a clean Web-API monolith with no node builtins', () => {
    const code = state.fs.get('private/@fixture/saframework@0.0.1/echo/echo.server.mjs');

    expect(code, 'server monolith emitted at private/<pkg>@<ver>/<tile>/<tileBase>.server.mjs').toBeTruthy();
    expect(/from\s*['"]node:|require\(\s*['"]node:/.test(code), 'monolith has NO node: builtins').toBe(false);
    expect(/^\s*import\s/m.test(code), 'monolith is self-contained (DI + zod + core bundled in)').toBe(false);
    expect(/export/.test(code) && code.includes('module'), 'monolith exports `module`').toBe(true);
    // the framework machinery (DI container + decorator) is actually bundled, not left as bare externals
    expect(code.includes('@mosetta/server-action/action/'), 'synthetic DI token (DiServerAction) bundled in').toBe(true);
    expect(code.includes('__decorateClass') || code.includes('__decorate'), 'decorator machinery bundled in').toBe(true);
    expect(code.includes('createSchema'), 'action schema defined').toBe(true);
    // The WHOLE execution aspect (DI walk + zod validation + serialization) lives in
    // defineServerSide and bundles INTO the monolith — the glue is pure transport. The former
    // lean-monolith design (zod injected by the glue at exec time) is deliberately retired: one copy
    // of di/zod per isolate, coder-controlled framework versions.
    expect(/ZodError|safeParse/.test(code), 'zod IS bundled — the execution aspect lives in the monolith').toBe(true);
    expect(code.includes('SERVER_ACTION_NOT_FOUND'), 'executor aspect (action resolve + error mapping) bundled in').toBe(true);
  });

  it('writes declarative action capabilities into the private release manifest', () => {
    const manifestRaw = state.fs.get('private/@fixture/saframework@0.0.1/manifest.json');
    expect(manifestRaw).toBeTruthy();
    const manifest = JSON.parse(manifestRaw);
    const echoEntity = manifest.entities.find((e) => e.id === '@fixture/saframework@0.0.1/echo/server');
    expect(echoEntity?.offers?.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'echo', capabilities: [] }),
      expect.objectContaining({ name: 'whence', capabilities: ['block.settings'] }),
    ]));
  });

  it('fails the build fatally when block.settings capability disagrees with ServerActionToken.blockContext', async () => {
    const baseFs = nodeBinding.fileSystem;
    const serverFile = path.join(root, 'tiles/echo/echo.server.ts');
    const overlaidFs = Object.assign(Object.create(Object.getPrototypeOf(baseFs)), baseFs, {
      readFile(p, enc) {
        const raw = baseFs.readFile(p, enc);
        if (path.resolve(p) !== path.resolve(serverFile) || typeof raw !== 'string') return raw;
        return raw.replace(
          '@DiServerAction(echoToken)',
          "@DiServerAction(echoToken, { capabilities: ['block.settings'] })",
        );
      },
    });
    await expect(build(root, { ...nodeBinding, fileSystem: overlaidFs, evaluate: evaluateModule, log: () => {} }))
      .rejects.toThrow(/blockContext: true/);
  }, COLD_BUILD_TIMEOUT);
});
