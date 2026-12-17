// End-to-end integration test for PM-0086 declarative ServerAction caching:
// Exercises React `useServerAction` + `useServerActionCache` + `notifyAuthChange` in jsdom
// wired via `FetchServerActionExecutor` to `FactoryGate` + `FsResponseCache` + `NodeWorkerLoader`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MessageChannel } from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { JSDOM } from 'jsdom';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from '../../build/src/build.mjs';
import { NodeFileSystem } from '../../build/src/node.mjs';
import { packageDirOf, PackagesResolver } from '../../build/src/packagesResolver.mjs';
import { scanCatalog } from '../../build/src/scanner.mjs';
import { createEsbuildEngine } from '../../cli/src/esbuildEngine.mjs';
import { evaluateModule } from '../../cli/src/evaluate.mjs';
import { frameworkFileOf, frameworkResolutions } from '../../cli/src/scanner.mjs';
import { NodeWorkerLoader } from '../../dev-runtime/src/dev-runtime.ts';
import { FactoryGate } from '../../server/src/FactoryGate.ts';
import { FsResponseCache } from '../../vps/src/fsResponseCache.ts';
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..', '..');
const nodeFS = new NodeFileSystem();
const frameworkDir = packageDirOf(nodeFS, frameworkFileOf('@mosetta/build'));
const R = fs.realpathSync(path.join(here, '..', 'node_modules'));
const REACT_ALIAS = {
  'react/jsx-runtime': path.join(R, 'react', 'jsx-runtime.js'),
  'react-dom/client': path.join(R, 'react-dom', 'client.js'),
  'react-dom': path.join(R, 'react-dom'),
  'react': path.join(R, 'react'),
  'scheduler': path.join(R, 'scheduler'),
};

function makePaletteFixture(tmpRoot, version) {
  const dir = path.join(tmpRoot, `palette-${version}`);
  fs.mkdirSync(path.join(dir, 'tiles', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: '@fixture/cachee2e',
    version,
    type: 'module',
    mosetta: { title: 'Cache E2E' },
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
    name: '@fixture/cachee2e',
    version,
    lockfileVersion: 3,
    packages: { '': { name: '@fixture/cachee2e', version } },
  }, null, 2));
  fs.symlinkSync(path.resolve(repoRoot, 'node_modules'), path.join(dir, 'node_modules'));
  fs.writeFileSync(path.join(dir, 'tiles/demo/demo.component.tsx'), `
    import { defineComponentSide } from '@mosetta/react';
    export default defineComponentSide({ Component() { return null; }, defaultSettings() { return {}; } });
  `);
  fs.writeFileSync(path.join(dir, 'tiles/demo/demoCommon.ts'), `
    import { ServerActionToken } from '@mosetta/server-action/core';
    export const serverRatesToken = new ServerActionToken<{ base: string }, { version: string; calls: number; headerNames: string[] }>({ actionName: 'serverRates' });
    export const personalProfileToken = new ServerActionToken<{ section: string }, { version: string; calls: number; callerId: string | null }>({ actionName: 'personalProfile', tags: ['profile'] });
    export const combinedToken = new ServerActionToken<{ base: string }, { version: string; calls: number }>({ actionName: 'combinedRates', tags: ['combined'] });
  `);
  fs.writeFileSync(path.join(dir, 'tiles/demo/demo.server.ts'), `
    import { defineServerSide, DiInject, DiServerAction, REQUEST_TOKEN, ServerAction } from '@mosetta/server-action/server';
    import type { ICreateSchema, IServerActionAccess } from '@mosetta/server-action/server';
    import { combinedToken, personalProfileToken, serverRatesToken } from './demoCommon';

    let serverCalls = 0;
    let personalCalls = 0;
    let combinedCalls = 0;

    @DiServerAction(serverRatesToken, { readOnly: true, cache: { server: { ttlSec: 300 } } })
    class ServerRatesAction extends ServerAction<{ base: string }, { version: string; calls: number; headerNames: string[] }> {
      constructor(@DiInject(REQUEST_TOKEN) private readonly request: Request) { super(); }
      authorize() { return true; }
      createSchema({ builder }: ICreateSchema) { return builder.object({ base: builder.string() }); }
      async action() {
        serverCalls += 1;
        return { version: ${JSON.stringify(version)}, calls: serverCalls, headerNames: [...this.request.headers.keys()].sort() };
      }
    }

    @DiServerAction(personalProfileToken, { cache: { client: { ttlSec: 60, swrSec: 120 } } })
    class PersonalProfileAction extends ServerAction<{ section: string }, { version: string; calls: number; callerId: string | null }> {
      private lastCaller: string | null = null;
      authorize({ caller }: IServerActionAccess<{ section: string }>) {
        this.lastCaller = typeof caller?.id === 'string' ? caller.id : null;
        return Boolean(caller);
      }
      createSchema({ builder }: ICreateSchema) { return builder.object({ section: builder.string() }); }
      async action() {
        personalCalls += 1;
        return { version: ${JSON.stringify(version)}, calls: personalCalls, callerId: this.lastCaller };
      }
    }

    @DiServerAction(combinedToken, { readOnly: true, cache: { server: { ttlSec: 300 }, client: { ttlSec: 30, swrSec: 60 } } })
    class CombinedRatesAction extends ServerAction<{ base: string }, { version: string; calls: number }> {
      authorize() { return true; }
      createSchema({ builder }: ICreateSchema) { return builder.object({ base: builder.string() }); }
      async action() {
        combinedCalls += 1;
        return { version: ${JSON.stringify(version)}, calls: combinedCalls };
      }
    }

    export default defineServerSide({ services: [ServerRatesAction, PersonalProfileAction, CombinedRatesAction] });
  `);
  return dir;
}

describe('PM-0086 end-to-end declarative ServerAction caching (server, client, combined, invalidation, logout)', () => {
  let tmp = '';
  let dom = null;
  let loader = null;
  const providerOrigin = 'http://provider.local';
  const appOrigin = 'http://site.local';

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-pm0086-e2e-'));
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: `${appOrigin}/`,
      pretendToBeVisual: true,
    });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    if (!globalThis.MessageChannel) globalThis.MessageChannel = MessageChannel;
    loader = new NodeWorkerLoader();
  }, 60_000);

  afterAll(async () => {
    await loader?.dispose?.();
    dom?.window?.close();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function buildSnapshot(version) {
    const dir = makePaletteFixture(tmp, version);
    const fileSystem = new NodeFileSystem();
    const catalog = {
      ...scanCatalog({ fileSystem, root: dir, frameworkDir, includeDev: false, log: () => undefined }),
      framework: frameworkResolutions(),
    };
    const resolver = new PackagesResolver({ fileSystem, catalog });
    return build(dir, {
      mode: 'development',
      fileSystem,
      resolver,
      engine: await createEsbuildEngine(),
      frameworkDir,
      evaluate: evaluateModule,
      log: () => undefined,
    });
  }

  function makeProviderFetch(snapshot, etag) {
    return async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const u = new URL(url);
      const rel = u.pathname.startsWith('/private/')
        ? `private/${u.pathname.slice('/private/'.length)}`
        : `public/${u.pathname.slice(1)}`;
      const content = snapshot.fs.get(rel);
      if (content === undefined) return new Response('not found', { status: 404 });
      return new Response(content, {
        status: 200,
        headers: {
          'content-type': rel.endsWith('.json') ? 'application/json' : 'text/javascript',
          etag: `"${etag}"`,
        },
      });
    };
  }

  it('exercises server cache, palette version invalidation, client TTL/SWR, combined mode, explicit invalidation, and logout reset', async () => {
    const snapV1 = await buildSnapshot('1.0.0');
    const snapV2 = await buildSnapshot('1.0.1');
    const fsCache = new FsResponseCache({ dir: path.join(tmp, 'fs-cache') });

    const gateV1 = new FactoryGate(loader, `${providerOrigin}/`, makeProviderFetch(snapV1, 'v1'), null, fsCache, 'proj-e2e');
    const gateV2 = new FactoryGate(loader, `${providerOrigin}/`, makeProviderFetch(snapV2, 'v2'), null, fsCache, 'proj-e2e');
    const pending = [];
    const waitUntil = (p) => { pending.push(p); };

    // 1) Server-cached action: 1st call from Alice strips cookies/identity; 2nd call from Bob hits FsResponseCache
    const s1 = await gateV1.fetch(new Request(`${appOrigin}/api/server-action/@fixture/cachee2e@1.0.0/demo/server/serverRates`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'session=alice',
        authorization: 'Bearer alice',
        'x-mosetta-identity': JSON.stringify({ id: 'alice' }),
      },
      body: JSON.stringify({ base: 'USD' }),
    }), undefined, undefined, waitUntil);
    await Promise.all(pending.splice(0));
    expect(s1.status).toBe(200);
    const body1 = await s1.json();
    expect(body1.version).toBe('1.0.0');
    expect(body1.calls).toBe(1);
    expect(body1.headerNames).not.toContain('cookie');
    expect(body1.headerNames).not.toContain('authorization');
    expect(body1.headerNames).not.toContain('x-mosetta-identity');

    const s2 = await gateV1.fetch(new Request(`${appOrigin}/api/server-action/@fixture/cachee2e@1.0.0/demo/server/serverRates`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'session=bob',
        'x-mosetta-identity': JSON.stringify({ id: 'bob' }),
      },
      body: JSON.stringify({ base: 'USD' }),
    }), undefined, undefined, waitUntil);
    expect(s2.status).toBe(200);
    expect(await s2.json()).toEqual(body1);

    // Palette version bump (1.0.0 -> 1.0.1) changes cache key automatically
    const s3 = await gateV2.fetch(new Request(`${appOrigin}/api/server-action/@fixture/cachee2e@1.0.1/demo/server/serverRates`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ base: 'USD' }),
    }), undefined, undefined, waitUntil);
    await Promise.all(pending.splice(0));
    expect(s3.status).toBe(200);
    const body3 = await s3.json();
    expect(body3.version).toBe('1.0.1');
    expect(body3.calls).toBe(1);

    // 2) Bundle and run a React client harness using `useServerAction`, `useServerActionCache`, and `notifyAuthChange`
    //    wired to real `FactoryGate` (combined mode + personal client-cached mode)!
    const harnessSrc = `
      import React, { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { DiContainer } from '@mosetta/di';
      import { ProvideDi, ProvideNode, nodeStatesOf } from '@mosetta/react/internal';
      import { notifyAuthChange, useServerAction, useServerActionCache } from '@mosetta/react/server-action';
      import { CLIENT_SERIALIZER_TOKEN, JsonClientSerializer, SERVER_ACTION_EXECUTOR_TOKEN, ServerActionToken } from '@mosetta/server-action/core';
      import { FetchServerActionExecutor, SERVER_DATA_MANAGER, ServerDataManager } from '@mosetta/server-action/client';
      import { EXECUTION_ENV_TOKEN, SSR_ACTION_RECORDER_TOKEN } from '@mosetta/server-action/internal';

      const personalToken = new ServerActionToken<{ section: string }, { version: string; calls: number; callerId: string | null }>({
        actionName: 'personalProfile',
        serverModuleName: 'demo',
        tags: ['profile'],
      });
      const combinedToken = new ServerActionToken<{ base: string }, { version: string; calls: number }>({
        actionName: 'combinedRates',
        serverModuleName: 'demo',
        tags: ['combined'],
      });

      class GateExecutor extends FetchServerActionExecutor {
        constructor(serializer: JsonClientSerializer, fetcher: typeof fetch) {
          super(serializer);
          (this as unknown as { fetchImpl: typeof fetch }).fetchImpl = fetcher;
        }
      }

      export async function runReactScenario(gateFetch: typeof fetch) {
        let nowMs = 1_000_000;
        let networkCalls = 0;
        let activeUser: string | null = 'alice';
        const countingFetch: typeof fetch = (input, init) => {
          networkCalls += 1;
          const req = new Request(typeof input === 'string' ? new URL(input, '${appOrigin}').toString() : input, init);
          const headers = new Headers(req.headers);
          if (activeUser) headers.set('x-mosetta-identity', JSON.stringify({ id: activeUser }));
          return gateFetch(new Request(req, { headers }));
        };

        const di = new DiContainer();
        const serializer = new JsonClientSerializer();
        di.registerValueOfToken(CLIENT_SERIALIZER_TOKEN, serializer);
        di.registerValueOfToken(SERVER_ACTION_EXECUTOR_TOKEN, new GateExecutor(serializer, countingFetch));
        di.registerServices(ServerDataManager);
        di.registerValueOfToken(EXECUTION_ENV_TOKEN, 'browser');
        di.registerValueOfToken(SSR_ACTION_RECORDER_TOKEN, null);

        const manager = di.getByToken(SERVER_DATA_MANAGER);
        manager.setClock(() => nowMs);
        manager.enableBrowserAuthReset();
        manager.setUserScope('alice');

        nodeStatesOf(di).set('root-node', {
          node: { id: 'root-node', reference: '@fixture/cachee2e@1.0.0/demo/component', children: [] },
          ssrRendered: false,
          children: [],
        } as never);

        let cacheApi: ReturnType<typeof useServerActionCache> | null = null;
        let toggleView: ((v: boolean) => void) | null = null;

        function PersonalView() {
          const profile = useServerAction({ token: personalToken, input: { section: 'main' } });
          const combined = useServerAction({ token: combinedToken, input: { base: 'USD' } });
          cacheApi = useServerActionCache();
          return (
            <div>
              <span id="profile">{profile.isSuccess() ? \`\${profile.serverData.callerId}:\${profile.serverData.calls}\` : profile.isError() ? \`err:\${profile.serverError.code}\` : 'loading'}</span>
              <span id="combined">{combined.isSuccess() ? \`c:\${combined.serverData.calls}\` : 'loading'}</span>
            </div>
          );
        }

        function App() {
          const [show, setShow] = useState(true);
          toggleView = setShow;
          return show ? <PersonalView /> : <div id="hidden">hidden</div>;
        }

        const container = document.getElementById('root')!;
        const root = createRoot(container);
        const waitFor = async (predicate: () => boolean, label: string) => {
          const deadline = Date.now() + 10_000;
          while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 10));
            if (!manager.hasInflight() && predicate()) return;
          }
          throw new Error(\`timed out waiting for \${label}: profile=\${container.querySelector('#profile')?.textContent}, combined=\${container.querySelector('#combined')?.textContent}, inflight=\${manager.hasInflight()}\`);
        };
        const settle = async () => {
          for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 10));
        };

        root.render(
          <ProvideDi di={di}>
            <ProvideNode value={{ id: 'root-node' }}>
              <App />
            </ProvideNode>
          </ProvideDi>,
        );
        await waitFor(
          () => container.querySelector('#profile')?.textContent !== 'loading'
            && container.querySelector('#combined')?.textContent !== 'loading',
          'initial render',
        );

        const initial = {
          profile: container.querySelector('#profile')?.textContent,
          combined: container.querySelector('#combined')?.textContent,
          networkCalls,
        };

        // Unmount & remount within ttlSec (10s < 30s/60s) -> 0 additional network calls
        toggleView!(false);
        await waitFor(() => Boolean(container.querySelector('#hidden')), 'unmount 1');
        nowMs += 10_000;
        toggleView!(true);
        await waitFor(() => Boolean(container.querySelector('#profile')), 'remount within ttl');
        await settle();
        const withinTtl = {
          profile: container.querySelector('#profile')?.textContent,
          combined: container.querySelector('#combined')?.textContent,
          networkCalls,
        };

        // Advance to 40s (combined ttlSec=30 expired into swrSec=60; personal ttlSec=60 still fresh)
        // Combined triggers SWR background fetch (hits server FsResponseCache -> still c:1, +1 network call)
        toggleView!(false);
        await waitFor(() => Boolean(container.querySelector('#hidden')), 'unmount 2');
        nowMs += 30_000;
        toggleView!(true);
        await waitFor(() => networkCalls >= 3 && Boolean(container.querySelector('#combined')), 'combined SWR revalidation');
        await settle();
        const duringCombinedSwr = {
          profile: container.querySelector('#profile')?.textContent,
          combined: container.querySelector('#combined')?.textContent,
          networkCalls,
        };

        // Explicit invalidation via useServerActionCache().invalidateAction(personalToken)
        cacheApi!.invalidateAction(personalToken);
        await waitFor(() => container.querySelector('#profile')?.textContent === 'alice:2', 'explicit invalidation');
        const afterInvalidate = {
          profile: container.querySelector('#profile')?.textContent,
          networkCalls,
        };

        // Switch user (alice -> bob) via notifyAuthChange('bob'): resets personal cache and fetches bob's data
        activeUser = 'bob';
        notifyAuthChange('bob');
        await waitFor(
          () => Boolean(container.querySelector('#profile')?.textContent?.startsWith('bob:'))
            && container.querySelector('#combined')?.textContent === 'c:1',
          'user switch to bob',
        );
        const afterUserSwitch = {
          profile: container.querySelector('#profile')?.textContent,
          combined: container.querySelector('#combined')?.textContent,
          networkCalls,
        };

        // Sign out (bob -> null) via notifyAuthChange(null): personal action fails 401 (no stale bob data)
        activeUser = null;
        notifyAuthChange(null);
        await waitFor(
          () => container.querySelector('#profile')?.textContent === 'err:SERVER_ACTION_UNAUTHORIZED',
          'logout 401 reset',
        );
        const afterLogout = {
          profile: container.querySelector('#profile')?.textContent,
        };

        root.unmount();
        manager.dispose();
        return { initial, withinTtl, duringCombinedSwr, afterInvalidate, afterUserSwitch, afterLogout };
      }
    `;

    const bundled = await esbuild.build({
      stdin: { contents: harnessSrc, resolveDir: here, loader: 'tsx', sourcefile: 'react-cache-harness.tsx' },
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      write: false,
      alias: REACT_ALIAS,
      tsconfigRaw: { compilerOptions: { experimentalDecorators: true, jsx: 'react-jsx' } },
    });
    const outFile = path.join(tmp, 'react-cache-harness.mjs');
    fs.writeFileSync(outFile, bundled.outputFiles[0].text);
    const { runReactScenario } = await import(pathToFileURL(outFile).href);

    const res = await runReactScenario(async (request) => {
      const response = await gateV1.fetch(request, undefined, undefined, waitUntil);
      await Promise.all(pending.splice(0));
      return response;
    });

    expect(res.initial).toEqual({ profile: 'alice:1', combined: 'c:1', networkCalls: 2 });
    // Within TTL: 0 network calls on remount
    expect(res.withinTtl).toEqual({ profile: 'alice:1', combined: 'c:1', networkCalls: 2 });
    // Combined enters SWR (triggers 1 network call -> served from server FsResponseCache so calls stays c:1!)
    expect(res.duringCombinedSwr).toEqual({ profile: 'alice:1', combined: 'c:1', networkCalls: 3 });
    // Explicit invalidation refetches personal profile (alice:2)
    expect(res.afterInvalidate).toEqual({ profile: 'alice:2', networkCalls: 4 });
    // User switch alice -> bob clears cache and fetches bob's profile while combined hits server cache (c:1)
    expect(res.afterUserSwitch.profile).toMatch(/^bob:\d+$/);
    expect(res.afterUserSwitch.combined).toBe('c:1');
    expect(res.afterUserSwitch.networkCalls).toBe(6);
    // Logout clears cache -> personal profile returns 401 SERVER_ACTION_UNAUTHORIZED (never stale bob data)
    expect(res.afterLogout.profile).toBe('err:SERVER_ACTION_UNAUTHORIZED');
  }, COLD_BUILD_TIMEOUT);
});
