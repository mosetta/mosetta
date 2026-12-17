import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { build } from '../../build/src/build.mjs';
import { NodeFileSystem } from '../../build/src/node.mjs';
import { packageDirOf, PackagesResolver } from '../../build/src/packagesResolver.mjs';
import { checkServerActionCaching } from '../../build/src/preflight.mjs';
import { scanCatalog } from '../../build/src/scanner.mjs';
import { createEsbuildEngine } from '../../cli/src/esbuildEngine.mjs';
import { evaluateModule } from '../../cli/src/evaluate.mjs';
import { frameworkFileOf, frameworkResolutions } from '../../cli/src/scanner.mjs';

const nodeFS = new NodeFileSystem();
const repoRoot = path.resolve(import.meta.dirname, '../../..');
const frameworkDir = packageDirOf(nodeFS, frameworkFileOf('@mosetta/build')) ?? repoRoot;
const enginePromise = createEsbuildEngine();
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeFixture(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-sa-cache-'));
  tempDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'cache-demo',
    version: '1.0.0',
    type: 'module',
    mosetta: { title: 'Cache Demo' },
    exports: {
      './*': './tiles/*/*.component.tsx',
      './*/server': './tiles/*/*.server.ts',
    },
    dependencies: {
      react: '19.2.0',
      'react-dom': '19.2.0',
      '@mosetta/react': '0.0.60',
      '@mosetta/server-action': '0.0.60',
    },
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
    name: 'cache-demo',
    version: '1.0.0',
    lockfileVersion: 3,
    packages: { '': { name: 'cache-demo', version: '1.0.0' } },
  }, null, 2));
  fs.symlinkSync(path.resolve(repoRoot, 'node_modules'), path.join(dir, 'node_modules'));
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  const catalog = {
    ...scanCatalog({ fileSystem: nodeFS, root: dir, frameworkDir, includeDev: false, log: () => undefined }),
    framework: frameworkResolutions(),
  };
  const resolver = new PackagesResolver({ fileSystem: nodeFS, catalog });
  return { dir, resolver };
}

describe('PM-0086 mosetta build preflight for @DiServerAction cache', () => {
  it('validates offers directly via checkServerActionCaching', () => {
    expect(() => checkServerActionCaching({
      full: 'cache-demo@1.0.0/rates/server',
      offers: { actions: [{ name: 'get', cache: { server: { ttlSec: 300 }, client: { ttlSec: 60, swrSec: 120 } }, capabilities: [] }] },
    })).not.toThrow();

    expect(() => checkServerActionCaching({
      full: 'cache-demo@1.0.0/rates/server',
      offers: { actions: [{ name: 'get', cache: { server: { ttlSec: 300 } }, permission: { name: 'a.b', target: 'project', title: 'T', about: 'A' } }] },
    })).toThrow(/UNSAFE_SERVER_ACTION_CACHE/);

    expect(() => checkServerActionCaching({
      full: 'cache-demo@1.0.0/rates/server',
      offers: { actions: [{ name: 'get', cache: { server: { ttlSec: 300 } }, capabilities: ['content.read'] }] },
    })).toThrow(/UNSAFE_SERVER_ACTION_CACHE/);

    expect(() => checkServerActionCaching({
      full: 'cache-demo@1.0.0/rates/server',
      offers: { actions: [{ name: 'get', cache: { client: { ttlSec: -1 } } }] },
    })).toThrow(/INVALID_ACTION_CACHE/);
  });

  it('builds valid client, server, and combined cached actions and writes cache policy into private offers manifest', async () => {
    const fixture = makeFixture({
      'tiles/rates/rates.component.tsx': `
        import { defineComponentSide } from '@mosetta/react';
        export default defineComponentSide({ Component() { return null; }, defaultSettings() { return {}; } });
      `,
      'tiles/rates/ratesCommon.ts': `
        import { ServerActionToken } from '@mosetta/server-action/core';
        export const publicRates = new ServerActionToken<{ base: string }, { rate: number }>({ actionName: 'publicRates' });
        export const combinedRates = new ServerActionToken<{ base: string }, { rate: number }>({ actionName: 'combinedRates' });
        export const personalStats = new ServerActionToken<{ range: string }, { total: number }>({ actionName: 'personalStats' });
      `,
      'tiles/rates/rates.server.ts': `
        import { defineServerSide, DiServerAction, ServerAction } from '@mosetta/server-action/server';
        import type { ICreateSchema, IServerActionAccess } from '@mosetta/server-action/server';
        import { combinedRates, personalStats, publicRates } from './ratesCommon';

        @DiServerAction(publicRates, { readOnly: true, cache: { server: { ttlSec: 300 } } })
        class PublicRates extends ServerAction<{ base: string }, { rate: number }> {
          authorize() { return true; }
          createSchema({ builder }: ICreateSchema) { return builder.object({ base: builder.string() }); }
          async action() { return { rate: 1.1 }; }
        }

        @DiServerAction(combinedRates, { readOnly: true, cache: { server: { ttlSec: 300 }, client: { ttlSec: 60, swrSec: 120 } } })
        class CombinedRates extends ServerAction<{ base: string }, { rate: number }> {
          authorize() { return true; }
          createSchema({ builder }: ICreateSchema) { return builder.object({ base: builder.string() }); }
          async action() { return { rate: 1.2 }; }
        }

        @DiServerAction(personalStats, {
          cache: { client: { ttlSec: 60, swrSec: 300 } },
          capabilities: ['content.read'],
          permission: { name: 'cache-demo.stats.read', target: 'project', title: 'Stats', about: 'Read personal stats' },
        })
        class PersonalStats extends ServerAction<{ range: string }, { total: number }> {
          authorize({ caller }: IServerActionAccess<{ range: string }>) { return Boolean(caller); }
          createSchema({ builder }: ICreateSchema) { return builder.object({ range: builder.string() }); }
          async action() { return { total: 42 }; }
        }

        export default defineServerSide({ services: [PublicRates, CombinedRates, PersonalStats] });
      `,
    });

    const snapshot = await build(fixture.dir, {
      mode: 'production',
      fileSystem: nodeFS,
      resolver: fixture.resolver,
      engine: await enginePromise,
      frameworkDir,
      evaluate: evaluateModule,
      log: () => undefined,
    });

    const manifestRaw = snapshot.fs.get('private/cache-demo@1.0.0/manifest.json');
    expect(manifestRaw).toBeDefined();
    const manifest = JSON.parse(Buffer.from(manifestRaw).toString('utf8')) as {
      entities: Array<{ id: string; offers?: { actions: Array<{ name: string; cache?: unknown }> } }>;
    };
    const serverEntity = manifest.entities.find((e) => e.id === 'cache-demo@1.0.0/rates/server');
    expect(serverEntity?.offers?.actions.find((a) => a.name === 'publicRates')?.cache).toEqual({ server: { ttlSec: 300 } });
    expect(serverEntity?.offers?.actions.find((a) => a.name === 'combinedRates')?.cache).toEqual({ server: { ttlSec: 300 }, client: { ttlSec: 60, swrSec: 120 } });
    expect(serverEntity?.offers?.actions.find((a) => a.name === 'personalStats')?.cache).toEqual({ client: { ttlSec: 60, swrSec: 300 } });
  });

  it('fails mosetta build when cache.server is combined with caller authorization in authorize() (even in production minified builds)', async () => {
    const fixture = makeFixture({
      'tiles/unsafe/unsafe.component.tsx': `
        import { defineComponentSide } from '@mosetta/react';
        export default defineComponentSide({ Component() { return null; }, defaultSettings() { return {}; } });
      `,
      'tiles/unsafe/unsafe.server.ts': `
        import { ServerActionToken } from '@mosetta/server-action/core';
        import { defineServerSide, DiServerAction, ServerAction } from '@mosetta/server-action/server';
        import type { ICreateSchema, IServerActionAccess } from '@mosetta/server-action/server';

        const tok = new ServerActionToken<{}, { secret: string }>({ actionName: 'secretRead' });

        @DiServerAction(tok, { cache: { server: { ttlSec: 120 } } })
        class UnsafeAction extends ServerAction<{}, { secret: string }> {
          authorize({ caller }: IServerActionAccess<{}>) { return Boolean(caller); }
          createSchema({ builder }: ICreateSchema) { return builder.object({}); }
          async action() { return { secret: 'personal' }; }
        }

        export default defineServerSide({ services: [UnsafeAction] });
      `,
    });

    await expect(build(fixture.dir, {
      mode: 'production',
      fileSystem: nodeFS,
      resolver: fixture.resolver,
      engine: await enginePromise,
      frameworkDir,
      evaluate: evaluateModule,
      log: () => undefined,
    })).rejects.toThrow(/cannot use cache\.server.*caller identity/i);
  });

  it('fails mosetta build when cache.server is combined with permission or private capabilities', async () => {
    const fixture = makeFixture({
      'tiles/unsafeCap/unsafeCap.component.tsx': `
        import { defineComponentSide } from '@mosetta/react';
        export default defineComponentSide({ Component() { return null; }, defaultSettings() { return {}; } });
      `,
      'tiles/unsafeCap/unsafeCap.server.ts': `
        import { ServerActionToken } from '@mosetta/server-action/core';
        import { defineServerSide, DiServerAction, ServerAction } from '@mosetta/server-action/server';
        import type { ICreateSchema } from '@mosetta/server-action/server';

        const tok = new ServerActionToken<{}, { ok: boolean }>({ actionName: 'privateCapRead' });

        @DiServerAction(tok, { cache: { server: { ttlSec: 120 } }, capabilities: ['host.outbound'] })
        class UnsafeCapAction extends ServerAction<{}, { ok: boolean }> {
          authorize() { return true; }
          createSchema({ builder }: ICreateSchema) { return builder.object({}); }
          async action() { return { ok: true }; }
        }

        export default defineServerSide({ services: [UnsafeCapAction] });
      `,
    });

    await expect(build(fixture.dir, {
      mode: 'production',
      fileSystem: nodeFS,
      resolver: fixture.resolver,
      engine: await enginePromise,
      frameworkDir,
      evaluate: evaluateModule,
      log: () => undefined,
    })).rejects.toThrow(/private capability "host\.outbound"/i);
  });
});
