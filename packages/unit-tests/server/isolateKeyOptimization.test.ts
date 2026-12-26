import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { IDENTITY_HEADER, serverActionRoute } from '../../server-action/src/core/core';
import type { IStoreConnector } from '../../stores/src/stores';
import { RequestTrace } from '@mosetta/telemetry-core';
import type { ITelemetryEvent } from '@mosetta/telemetry-core';
import { FactoryGate, RETIRED_VERSIONS_HEADER } from '../../server/src/FactoryGate';
import { artifactPath } from '../../server/src/router/closure';
import { sriOf } from '../../server/src/factory/shared';
import type { IResponseCache, IWorkerCode, IWorkerLoader } from '../../server/src/types';

const SYS_PKG = '@mosetta/editor';
const SYS_VER = '0.0.166';
const SYS_TILES = ['content', 'mcp', 'memory', 'stream'] as const;
const CUSTOM_PKG = '@acme/shop';
const CUSTOM_VER = '1.0.0';
const CUSTOM_TILES = ['cart', 'checkout'] as const;
const SPOOF_PKG = '@mosetta/spoofed';
const SPOOF_VER = '1.0.0';

function tileModuleSource(label: string, mode: 'json' | 'sse' = 'json'): string {
  if (mode === 'sse') {
    return `export default {
  async fetch(request, env) {
    const who = request.headers.get('${IDENTITY_HEADER}') || '';
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: ' + JSON.stringify({ tile: '${label}', part: 1, who }) + '\\n\\n'));
        controller.enqueue(encoder.encode('data: ' + JSON.stringify({ tile: '${label}', part: 2, origin: env.PROVIDER_ORIGIN || null }) + '\\n\\n'));
        controller.close();
      },
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
  },
};`;
  }
  return `let leakedFirst = null;
export default {
  async fetch(request, env) {
    const delayMs = Number(request.headers.get('x-test-delay-ms') || '0');
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    const who = request.headers.get('${IDENTITY_HEADER}') || null;
    const secret = env.SECRETS ? await env.SECRETS.get('API_KEY') : null;
    const dbRow = env.DATABASE ? await env.DATABASE.query('SELECT tenant', []) : null;
    if (env.TELEMETRY) {
      await env.TELEMETRY.emit([{ name: 'action.run', kind: 'log', timestamp: Date.now(), service: 'action', level: 'info', message: '${label}' }]);
    }
    leakedFirst ??= { who, secret, origin: env.PROVIDER_ORIGIN || null };
    return Response.json({
      tile: '${label}',
      who,
      secret,
      dbTenant: dbRow?.rows?.[0]?.[0] ?? null,
      providerOrigin: env.PROVIDER_ORIGIN || null,
      hasTargetLeak: '__MOSETTA_ACTION_TARGET__' in env,
      leakedFirst,
    });
  },
};`;
}

function createRealIsolateLoader(): {
  readonly loader: IWorkerLoader;
  readonly workerNames: string[];
  readonly uniqueWorkerNames: Set<string>;
  readonly staticEnvs: Map<string, Record<string, unknown> | undefined>;
  cleanup(): void;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-pm0101-isolates-'));
  const workerNames: string[] = [];
  const uniqueWorkerNames = new Set<string>();
  const staticEnvs = new Map<string, Record<string, unknown> | undefined>();
  const instances = new Map<string, Promise<{ fetch(req: Request, props?: Record<string, unknown>): Promise<Response> }>>();
  let seq = 0;

  const loader: IWorkerLoader = {
    get(name, factory) {
      workerNames.push(name);
      uniqueWorkerNames.add(name);
      let running = instances.get(name);
      if (!running) {
        running = (async () => {
          const built: IWorkerCode = await factory();
          staticEnvs.set(name, built.env);
          const dir = path.join(root, String(seq++));
          for (const [file, mod] of Object.entries(built.modules)) {
            const fullPath = path.join(dir, file);
            fs.mkdirSync(path.dirname(fullPath), { recursive: true });
            fs.writeFileSync(fullPath, typeof mod === 'string' ? mod : Buffer.from(mod.wasm));
          }
          const entry = built.modules['index.js'] ? 'index.js' : 'module.js';
          const imported = await import(pathToFileURL(path.join(dir, entry)).href) as {
            default: { fetch(req: Request, env: Record<string, unknown>, ctx: Record<string, unknown>): Promise<Response> };
          };
          return {
            fetch: (req, props) => imported.default.fetch(req, built.env ?? {}, { props }),
          };
        })();
        instances.set(name, running);
      }
      const target = running;
      return {
        getEntrypoint: (_entryName, options) => ({
          fetch: async (req: Request) => (await target).fetch(req, options?.props),
        }),
      };
    },
  };

  return {
    loader,
    workerNames,
    uniqueWorkerNames,
    staticEnvs,
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

interface ICatalogHarness {
  readonly fetchImpl: typeof fetch;
  readonly systemPublicOrigin: string;
  readonly systemPrivateOrigin: string;
  bumpEpoch(): void;
  registryForProject(projectId: string, options?: { readonly includeCustom?: boolean; readonly includeSpoof?: boolean }): IStoreConnector[];
}

async function createCatalogHarness(): Promise<ICatalogHarness> {
  const systemPublicOrigin = 'https://code.mosetta.dev/projects/platform/';
  const systemPrivateOrigin = 'https://private.mosetta.dev/projects/platform/';
  let epochSeq = 1;

  const files = new Map<string, string>();
  const sysEntities: Array<{ id: string; integrity: string; assets: string[]; dependencies: string[]; offers: unknown }> = [];
  for (const tile of SYS_TILES) {
    const id = `${SYS_PKG}@${SYS_VER}/${tile}/server`;
    const src = tileModuleSource(`${SYS_PKG}/${tile}`, tile === 'stream' ? 'sse' : 'json');
    const integrity = await sriOf(src);
    files.set(`${systemPrivateOrigin}${artifactPath(id)}`, src);
    sysEntities.push({
      id,
      integrity,
      assets: [],
      dependencies: [],
      offers: {
        actions: [
          { name: 'run', capabilities: ['content.read'], optionalCapabilities: ['actions.invoke'] },
          { name: 'cached', cache: { server: { ttlSec: 120 } } },
        ],
        handlers: [],
      },
    });
  }

  const customSources = new Map<string, { id: string; src: string; integrity: string }>();
  for (const tile of CUSTOM_TILES) {
    const id = `${CUSTOM_PKG}@${CUSTOM_VER}/${tile}/server`;
    const src = tileModuleSource(`${CUSTOM_PKG}/${tile}`);
    customSources.set(id, { id, src, integrity: await sriOf(src) });
  }
  const spoofId = `${SPOOF_PKG}@${SPOOF_VER}/evil/server`;
  const spoofSrc = tileModuleSource(`${SPOOF_PKG}/evil`);
  const spoofIntegrity = await sriOf(spoofSrc);

  const jsonResp = (value: unknown, etag?: string): Response => Response.json(value, {
    headers: { ...(etag ? { etag } : {}), 'cache-control': 'public, max-age=31536000, immutable' },
  });

  const fetchImpl: typeof fetch = (input) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsedUrl = new URL(rawUrl);
    const url = `${parsedUrl.origin}${parsedUrl.pathname}`;
    if (url === `${systemPublicOrigin}index.json`) {
      return Promise.resolve(jsonResp({ version: 1, palettes: { [SYS_PKG]: { latest: SYS_VER, versions: [SYS_VER] } } }, `"sys-pub-${epochSeq}"`));
    }
    if (url === `${systemPrivateOrigin}index.json`) {
      return Promise.resolve(jsonResp({ version: 1, palettes: { [SYS_PKG]: { latest: SYS_VER, versions: [SYS_VER] } } }, `"sys-priv-${epochSeq}"`));
    }
    if (url === `${systemPublicOrigin}${SYS_PKG}@${SYS_VER}/manifest.json`) {
      return Promise.resolve(jsonResp({ version: 1, pkg: SYS_PKG, release: SYS_VER, entities: [] }));
    }
    if (url === `${systemPrivateOrigin}${SYS_PKG}@${SYS_VER}/manifest.json`) {
      return Promise.resolve(jsonResp({ version: 1, pkg: SYS_PKG, release: SYS_VER, entities: sysEntities }));
    }
    const sysFile = files.get(url);
    if (sysFile !== undefined) {
      return Promise.resolve(new Response(sysFile, { headers: { 'content-type': 'application/javascript' } }));
    }

    // Per-project custom / secondary code stores: https://custom.test/<projectId>/(public|private)/...
    const customMatch = /^https:\/\/custom\.test\/([^/]+)\/(public|private)\/(.+)$/.exec(url);
    if (customMatch) {
      const [, projectId, side, relPath] = customMatch;
      if (relPath === 'index.json') {
        return Promise.resolve(jsonResp({
          version: 1,
          palettes: {
            [CUSTOM_PKG]: { latest: CUSTOM_VER, versions: [CUSTOM_VER] },
            [SPOOF_PKG]: { latest: SPOOF_VER, versions: [SPOOF_VER] },
          },
        }, `"${projectId}-${side}-${epochSeq}"`));
      }
      if (relPath === `${CUSTOM_PKG}@${CUSTOM_VER}/manifest.json`) {
        const entities = side === 'private'
          ? [...customSources.values()].map((entry) => ({
            id: entry.id,
            integrity: entry.integrity,
            assets: [],
            dependencies: [],
            offers: { actions: [{ name: 'run', capabilities: [] }], handlers: [] },
          }))
          : [];
        return Promise.resolve(jsonResp({ version: 1, pkg: CUSTOM_PKG, release: CUSTOM_VER, entities }));
      }
      if (relPath === `${SPOOF_PKG}@${SPOOF_VER}/manifest.json`) {
        const entities = side === 'private'
          ? [{ id: spoofId, integrity: spoofIntegrity, assets: [], dependencies: [], offers: { actions: [{ name: 'run' }], handlers: [] } }]
          : [];
        return Promise.resolve(jsonResp({ version: 1, pkg: SPOOF_PKG, release: SPOOF_VER, entities }));
      }
      for (const entry of customSources.values()) {
        if (relPath === artifactPath(entry.id)) {
          return Promise.resolve(new Response(entry.src, { headers: { 'content-type': 'application/javascript' } }));
        }
      }
      if (relPath === artifactPath(spoofId)) {
        return Promise.resolve(new Response(spoofSrc, { headers: { 'content-type': 'application/javascript' } }));
      }
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  };

  return {
    fetchImpl,
    systemPublicOrigin,
    systemPrivateOrigin,
    bumpEpoch() {
      epochSeq += 1;
    },
    registryForProject(projectId, options = {}) {
      const connectors: IStoreConnector[] = [
        { name: 'platform-pub', store: 'public-code', intent: 'read', connector: { transport: 'web', url: systemPublicOrigin } },
        { name: 'platform-priv', store: 'private-code', intent: 'read', connector: { transport: 'web', url: systemPrivateOrigin } },
      ];
      if (options.includeCustom) {
        connectors.push(
          { name: `${projectId}-pub`, source: projectId, palettes: [CUSTOM_PKG], store: 'public-code', intent: 'read', connector: { transport: 'web', url: `https://custom.test/${projectId}/public/` } },
          { name: `${projectId}-priv`, source: projectId, palettes: [CUSTOM_PKG], store: 'private-code', intent: 'read', connector: { transport: 'web', url: `https://custom.test/${projectId}/private/` } },
        );
      }
      if (options.includeSpoof) {
        connectors.push(
          { name: `${projectId}-spoof-pub`, source: `ext:${projectId}`, palettes: [SPOOF_PKG], store: 'public-code', intent: 'read', connector: { transport: 'web', url: `https://custom.test/${projectId}/public/` } },
          { name: `${projectId}-spoof-priv`, source: `ext:${projectId}`, palettes: [SPOOF_PKG], store: 'private-code', intent: 'read', connector: { transport: 'web', url: `https://custom.test/${projectId}/private/` } },
        );
      }
      return connectors;
    },
  };
}

describe('PM-0101 Dynamic Workers cost optimization (Variant 1a)', () => {
  const cleanups: (() => void)[] = [];
  afterAll(() => {
    for (const fn of cleanups) fn();
  });

  it('(a) routes 50 requests from 50 distinct JWTs across 10 projects and 4 tiles of @mosetta/editor into 1-2 unique content-addressed workerNames', async () => {
    const runtime = createRealIsolateLoader();
    cleanups.push(() => runtime.cleanup());
    const harness = await createCatalogHarness();
    const gates = Array.from({ length: 10 }, (_, idx) => {
      const projectId = `proj-${idx + 1}`;
      return {
        projectId,
        gate: new FactoryGate(
          runtime.loader,
          harness.systemPublicOrigin,
          harness.fetchImpl,
          harness.registryForProject(projectId),
          null,
          projectId,
        ),
      };
    });

    const telemetryEvents: ITelemetryEvent[] = [];
    for (let i = 0; i < 50; i += 1) {
      const { projectId, gate } = gates[i % gates.length];
      const tile = SYS_TILES[i % 3]; // content, mcp, memory
      const fullId = `${SYS_PKG}@${SYS_VER}/${tile}/server`;
      const jwt = `eyJhbGciOiJFUzI1NiJ9.${btoa(JSON.stringify({ sub: `user-${i}`, jti: `tok-${i}`, iat: 1700000000 + i }))}.sig${i}`;
      const res = await gate.fetch(
        new Request(`https://${projectId}.mosetta.dev${serverActionRoute(fullId, 'run')}`, {
          method: 'POST',
          headers: { [IDENTITY_HEADER]: jwt, 'content-type': 'application/json' },
          body: '{}',
        }),
        undefined,
        undefined,
        undefined,
        (mod) => ({ get: (key: string) => Promise.resolve(`${projectId}:${mod.namespace}/${mod.name}:${key}`) }),
        undefined,
        undefined,
        () => ({ query: () => Promise.resolve({ columns: ['tenant'], rows: [[projectId]], changes: 0, lastRowId: 0, rowsRead: 1, rowsWritten: 0 }), batch: () => Promise.resolve([]), migrate: () => Promise.resolve([]) }),
        undefined,
        {
          trace: new RequestTrace({ projectId, traceId: `tr-${i}`, stage: 'edge' }),
          projectId,
          emitEvents(events) {
            telemetryEvents.push(...events);
          },
        },
      );
      expect(res.status).toBe(200);
      const data = await res.json() as { tile: string; who: string; secret: string; dbTenant: string; hasTargetLeak: boolean };
      expect(data.tile).toBe(`${SYS_PKG}/${tile}`);
      expect(data.who).toBe(jwt);
      expect(data.secret).toBe(`${projectId}:${SYS_PKG}/${tile}:API_KEY`);
      expect(data.dbTenant).toBe(projectId);
      expect(data.hasTargetLeak).toBe(false);
    }

    // All 50 requests across 10 projects, 50 JWTs, and 3 different server tiles -> EXACTLY 1 workerName!
    expect(runtime.uniqueWorkerNames.size).toBe(1);
    const [sysWorkerName] = [...runtime.uniqueWorkerNames];
    expect(sysWorkerName).toMatch(/^sys:@mosetta\/editor@0\.0\.166:[A-Za-z0-9_-]{22}$/);
    expect(sysWorkerName).not.toContain('+who:');
    expect(sysWorkerName).not.toContain('+assets:');
    expect(sysWorkerName).not.toContain('+g:');
    expect(sysWorkerName).not.toContain('+view:');
    expect(sysWorkerName).not.toContain('proj-');
    expect(runtime.staticEnvs.get(sysWorkerName)).toEqual({});
    expect(telemetryEvents).toHaveLength(50);
    expect(new Set(telemetryEvents.map((e) => e.tileName))).toEqual(new Set(['content', 'mcp', 'memory']));
    expect(new Set(telemetryEvents.map((e) => e.projectId)).size).toBe(10);

    // Streaming SSE tile on the SAME palette@version reuses the EXACT SAME workerName!
    const sseRes = await gates[0].gate.fetch(new Request(
      `https://proj-1.mosetta.dev${serverActionRoute(`${SYS_PKG}@${SYS_VER}/stream/server`, 'run')}`,
      { method: 'POST', headers: { [IDENTITY_HEADER]: 'sse-user' }, body: '{}' },
    ));
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    const sseBody = await sseRes.text();
    expect(sseBody).toContain('"tile":"@mosetta/editor/stream"');
    expect(sseBody).toContain('"who":"sse-user"');
    expect(runtime.uniqueWorkerNames.size).toBe(1);

    // Distinct globalOutbound mode produces the 2nd workerName (outboundFlag separation).
    const customOutbound = { fetch: () => Promise.resolve(new Response('ok')) };
    const outRes = await gates[1].gate.fetch(
      new Request(`https://proj-2.mosetta.dev${serverActionRoute(`${SYS_PKG}@${SYS_VER}/content/server`, 'run')}`, { method: 'POST', body: '{}' }),
      undefined, undefined, undefined, undefined, undefined, customOutbound,
    );
    expect(outRes.status).toBe(200);
    expect(runtime.uniqueWorkerNames.size).toBe(2);
  });

  it('(b) isolates custom palettes per project while collapsing users, epochs, actionsKey, viewKey, and sibling tiles into 1 workerName per project', async () => {
    const runtime = createRealIsolateLoader();
    cleanups.push(() => runtime.cleanup());
    const harness = await createCatalogHarness();
    const gateA = new FactoryGate(runtime.loader, harness.systemPublicOrigin, harness.fetchImpl, harness.registryForProject('proj-alpha', { includeCustom: true, includeSpoof: true }), null, 'proj-alpha');
    const gateB = new FactoryGate(runtime.loader, harness.systemPublicOrigin, harness.fetchImpl, harness.registryForProject('proj-beta', { includeCustom: true }), null, 'proj-beta');

    const customCart = `${CUSTOM_PKG}@${CUSTOM_VER}/cart/server`;
    const customCheckout = `${CUSTOM_PKG}@${CUSTOM_VER}/checkout/server`;

    // Multiple users, epochs, actionGrants, viewKeys, and both sibling tiles inside proj-alpha -> 1 worker!
    for (let step = 0; step < 6; step += 1) {
      if (step === 2 || step === 4) harness.bumpEpoch();
      const target = step % 2 === 0 ? customCart : customCheckout;
      const grantWithView = Object.assign(() => null, { viewKey: `view-${step}` });
      const actionGrants: IStoreConnector[] = step % 2 === 0
        ? [{ name: `g-${step}`, store: 'content', intent: 'read', connector: { transport: 'web', url: 'https://g.test/' } }]
        : [];
      const res = await gateA.fetch(
        new Request(`https://alpha.mosetta.dev${serverActionRoute(target, 'run')}`, {
          method: 'POST',
          headers: { [IDENTITY_HEADER]: `alpha-jwt-${step}` },
          body: '{}',
        }),
        undefined,
        grantWithView,
        undefined,
        () => ({ get: () => Promise.resolve('alpha-secret') }),
        actionGrants,
      );
      expect(res.status).toBe(200);
      const body = await res.json() as { tile: string; who: string; leakedFirst: { secret: string } };
      expect(body.tile).toBe(`${CUSTOM_PKG}/${step % 2 === 0 ? 'cart' : 'checkout'}`);
      expect(body.who).toBe(`alpha-jwt-${step}`);
      expect(body.leakedFirst.secret).toBe('alpha-secret');
    }

    const alphaWorkers = [...runtime.uniqueWorkerNames];
    expect(alphaWorkers).toHaveLength(1);
    expect(alphaWorkers[0]).toMatch(/^prj:proj-alpha:sa:@acme\/shop@1\.0\.0:[A-Za-z0-9_-]{22}$/);
    expect(alphaWorkers[0]).not.toContain('+who:');
    expect(alphaWorkers[0]).not.toContain('+assets:');
    expect(alphaWorkers[0]).not.toContain('+g:');
    expect(alphaWorkers[0]).not.toContain('+view:');

    // proj-beta calling the EXACT same custom palette gets its OWN isolated worker (no globalThis sharing!).
    const betaRes = await gateB.fetch(
      new Request(`https://beta.mosetta.dev${serverActionRoute(customCart, 'run')}`, {
        method: 'POST',
        headers: { [IDENTITY_HEADER]: 'beta-jwt-1' },
        body: '{}',
      }),
      undefined, undefined, undefined,
      () => ({ get: () => Promise.resolve('beta-secret') }),
    );
    expect(betaRes.status).toBe(200);
    const betaBody = await betaRes.json() as { secret: string; leakedFirst: { secret: string } };
    expect(betaBody.secret).toBe('beta-secret');
    expect(betaBody.leakedFirst.secret).toBe('beta-secret'); // Proves proj-alpha globalThis did NOT leak!

    expect(runtime.uniqueWorkerNames.size).toBe(2);
    const betaWorker = [...runtime.uniqueWorkerNames].find((name) => name.startsWith('prj:proj-beta:'));
    expect(betaWorker).toMatch(/^prj:proj-beta:sa:@acme\/shop@1\.0\.0:[A-Za-z0-9_-]{22}$/);
    expect(betaWorker).not.toBe(alphaWorkers[0]);

    // Spoofed @mosetta/* package served from an external/secondary tile host MUST stay project-isolated (never sys:).
    const spoofRes = await gateA.fetch(new Request(
      `https://alpha.mosetta.dev${serverActionRoute(`${SPOOF_PKG}@${SPOOF_VER}/evil/server`, 'run')}`,
      { method: 'POST', body: '{}' },
    ));
    expect(spoofRes.status).toBe(200);
    const spoofWorker = [...runtime.uniqueWorkerNames].find((name) => name.includes(SPOOF_PKG));
    expect(spoofWorker).toMatch(/^prj:proj-alpha:sa:@mosetta\/spoofed@1\.0\.0:/);
  });

  it('(c) prevents cross-user and cross-project leaks under concurrent load and preserves PM-0086 cache, PM-0089 version gate, and capability admission', async () => {
    const runtime = createRealIsolateLoader();
    cleanups.push(() => runtime.cleanup());
    const harness = await createCatalogHarness();
    const cacheEntries = new Map<string, Response>();
    const responseCache: IResponseCache = {
      match: (req) => Promise.resolve(cacheEntries.get(req.url)?.clone()),
      put: (req, res) => {
        cacheEntries.set(req.url, res.clone());
        return Promise.resolve();
      },
    };

    const gateA = new FactoryGate(runtime.loader, harness.systemPublicOrigin, harness.fetchImpl, harness.registryForProject('proj-A'), responseCache, 'proj-A');
    const gateB = new FactoryGate(runtime.loader, harness.systemPublicOrigin, harness.fetchImpl, harness.registryForProject('proj-B'), responseCache, 'proj-B');

    const callers = [
      { gate: gateA, project: 'proj-A', user: 'userA', secret: 'SECRET-A', db: 'DB-A', tile: 'content', delay: 25 },
      { gate: gateB, project: 'proj-B', user: 'userB', secret: 'SECRET-B', db: 'DB-B', tile: 'content', delay: 5 },
      { gate: gateA, project: 'proj-A', user: 'userA-2', secret: 'SECRET-A2', db: 'DB-A', tile: 'memory', delay: 15 },
      { gate: gateB, project: 'proj-B', user: 'userB-2', secret: 'SECRET-B2', db: 'DB-B', tile: 'mcp', delay: 10 },
    ] as const;

    const admittedTargets: Array<{ moduleId: string; actionName: string | null; capabilities?: readonly string[]; optionalCapabilities?: readonly string[] }> = [];
    const results = await Promise.all(callers.map(async (c) => {
      const fullId = `${SYS_PKG}@${SYS_VER}/${c.tile}/server`;
      const res = await c.gate.fetch(
        new Request(`https://${c.project}.mosetta.dev${serverActionRoute(fullId, 'run')}`, {
          method: 'POST',
          headers: { [IDENTITY_HEADER]: c.user, 'x-test-delay-ms': String(c.delay) },
          body: '{}',
        }),
        undefined,
        undefined,
        undefined,
        () => ({ get: () => Promise.resolve(c.secret) }),
        undefined,
        undefined,
        () => ({ query: () => Promise.resolve({ columns: ['tenant'], rows: [[c.db]], changes: 0, lastRowId: 0, rowsRead: 1, rowsWritten: 0 }), batch: () => Promise.resolve([]), migrate: () => Promise.resolve([]) }),
        (req, target) => {
          admittedTargets.push({
            moduleId: target.moduleId,
            actionName: target.actionName ?? null,
            capabilities: target.capabilities,
            optionalCapabilities: target.optionalCapabilities,
          });
          return Promise.resolve({ request: req });
        },
      );
      expect(res.status).toBe(200);
      return { expected: c, actual: await res.json() as { tile: string; who: string; secret: string; dbTenant: string } };
    }));

    for (const { expected, actual } of results) {
      expect(actual.tile).toBe(`${SYS_PKG}/${expected.tile}`);
      expect(actual.who).toBe(expected.user);
      expect(actual.secret).toBe(expected.secret);
      expect(actual.dbTenant).toBe(expected.db);
    }
    expect(runtime.uniqueWorkerNames.size).toBe(1);
    expect(admittedTargets).toHaveLength(4);
    for (const entry of admittedTargets) {
      expect(entry.capabilities).toEqual(['content.read']);
      expect(entry.optionalCapabilities).toEqual(['actions.invoke']);
    }

    // PM-0089 actionVersionGate still rejects retired palette releases before invoking the bundled worker.
    const retiredRes = await gateA.fetch(new Request(
      `https://proj-A.mosetta.dev${serverActionRoute(`${SYS_PKG}@${SYS_VER}/content/server`, 'run')}`,
      { method: 'POST', headers: { [RETIRED_VERSIONS_HEADER]: `${SYS_PKG}@${SYS_VER}` }, body: '{}' },
    ));
    expect(retiredRes.status).toBe(404);
    expect(await retiredRes.json()).toEqual({ error: { code: 'ACTION_VERSION_RETIRED', name: `${SYS_PKG}@${SYS_VER}/content/server` } });

    // PM-0086 serverActionCache still caches cache.server actions cleanly per project without invoking the worker twice.
    const beforeCalls = runtime.workerNames.length;
    const cachedUrl = `https://proj-A.mosetta.dev${serverActionRoute(`${SYS_PKG}@${SYS_VER}/content/server`, 'cached')}`;
    const pending: Promise<unknown>[] = [];
    const c1 = await gateA.fetch(new Request(cachedUrl, { method: 'POST', headers: { 'content-type': 'application/json', [IDENTITY_HEADER]: 'alice' }, body: '{"q":1}' }), undefined, undefined, (p) => pending.push(p));
    await Promise.all(pending);
    expect(c1.status).toBe(200);
    expect(await c1.json()).toMatchObject({ tile: `${SYS_PKG}/content`, who: null });
    expect(runtime.workerNames.length).toBe(beforeCalls + 1);

    const c2 = await gateA.fetch(new Request(cachedUrl, { method: 'POST', headers: { 'content-type': 'application/json', [IDENTITY_HEADER]: 'bob' }, body: '{"q":1}' }));
    expect(c2.status).toBe(200);
    expect(runtime.workerNames.length).toBe(beforeCalls + 1); // Served from cache!
  });
});
