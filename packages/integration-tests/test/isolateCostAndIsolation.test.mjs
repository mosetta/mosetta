import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { freePort } from './harness/freePort.mjs';
import { nativeFixtureFetch } from './harness/nativeFixtureFetch.mjs';
import { killWorkerd, resolveWorkerdBin, spawnWorkerd, writeWorkerdConfig } from './harness/workerd.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

const WORKER_SOURCE = `
import { WorkerEntrypoint } from 'cloudflare:workers';
import { FactoryGate } from '../../server/src/FactoryGate.ts';
import { artifactPath } from '../../server/src/router/closure.ts';
import { sriOf } from '../../server/src/factory/shared.ts';
import { IDENTITY_HEADER, serverActionRoute } from '../../server-action/src/core/core.ts';

const SYS_PKG = '@mosetta/editor';
const SYS_VER = '0.0.166';
const SYS_TILES = ['content', 'mcp', 'memory', 'stream'];
const CUSTOM_PKG = '@acme/shop';
const CUSTOM_VER = '1.0.0';
const CUSTOM_TILES = ['cart', 'checkout'];
const SPOOF_PKG = '@mosetta/spoofed';
const SPOOF_VER = '1.0.0';
const SYS_PUB = 'https://code.mosetta.dev/projects/platform/';
const SYS_PRIV = 'https://private.mosetta.dev/projects/platform/';
const SYS_EMPTY_PUB = 'https://code.mosetta.dev/projects/platform-empty/';
const SYS_EMPTY_PRIV = 'https://private.mosetta.dev/projects/platform-empty/';
const EDITOR_PUB = 'https://code.mosetta.dev/projects/editor/';
const EDITOR_PRIV = 'https://private.mosetta.dev/projects/editor/';

const SECRETS_TABLE = {
  'proj-alpha': { API_KEY: 'ALPHA-SECRET-KEY', ALPHA_ONLY: 'ONLY-FOR-ALPHA' },
  'proj-beta': { API_KEY: 'BETA-SECRET-KEY' },
};

export class SecretsCap extends WorkerEntrypoint {
  get(key) {
    const { project, namespace, module: tile } = this.ctx.props;
    const projectSecrets = SECRETS_TABLE[project];
    if (projectSecrets && Object.prototype.hasOwnProperty.call(projectSecrets, key)) {
      return projectSecrets[key];
    }
    if (key === 'API_KEY') return project + ':' + namespace + '/' + tile + ':' + key;
    return null;
  }
}

export class DatabaseCap extends WorkerEntrypoint {
  query(sql) {
    const { project } = this.ctx.props;
    return {
      columns: ['tenant', 'sql'],
      rows: [['db-' + project, sql]],
      changes: 0,
      lastRowId: 0,
      rowsRead: 1,
      rowsWritten: 0,
    };
  }
  batch() { return []; }
  migrate() { return []; }
}

export class OutboundCap extends WorkerEntrypoint {
  fetch() {
    return new Response(JSON.stringify({ outbound: 'custom-cap' }), {
      headers: { 'content-type': 'application/json' },
    });
  }
}

function tileSource(label, mode = 'json') {
  if (mode === 'sse') {
    return \`export default {
  async fetch(request, env) {
    const who = request.headers.get('\${IDENTITY_HEADER}') || '';
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: ' + JSON.stringify({ tile: '\${label}', part: 1, who }) + '\\\\n\\\\n'));
        controller.enqueue(encoder.encode('data: ' + JSON.stringify({ tile: '\${label}', part: 2, origin: env.PROVIDER_ORIGIN || null }) + '\\\\n\\\\n'));
        controller.close();
      },
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
  },
};\`;
  }
  return \`let isolateCalls = 0;
let firstCaller = null;
export default {
  async fetch(request, env) {
    isolateCalls += 1;
    const callNumber = isolateCalls;
    const delayMs = Number(request.headers.get('x-test-delay-ms') || '0');
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    const who = request.headers.get('\${IDENTITY_HEADER}') || null;
    const secret = env.SECRETS ? await env.SECRETS.get('API_KEY') : null;
    const alphaOnly = env.SECRETS ? await env.SECRETS.get('ALPHA_ONLY') : null;
    const dbRow = env.DATABASE ? await env.DATABASE.query('SELECT tenant', []) : null;
    firstCaller ??= { who, secret, dbTenant: dbRow?.rows?.[0]?.[0] ?? null };
    return Response.json({
      tile: '\${label}',
      callNumber,
      isolateCalls,
      firstCaller,
      who,
      secret,
      alphaOnly,
      dbTenant: dbRow?.rows?.[0]?.[0] ?? null,
      providerOrigin: env.PROVIDER_ORIGIN || null,
      hasTargetLeak: '__MOSETTA_ACTION_TARGET__' in env,
    });
  },
};\`;
}

let statePromise = null;

async function initState() {
  const files = new Map();
  const sysEntities = [];
  for (const tile of SYS_TILES) {
    const id = SYS_PKG + '@' + SYS_VER + '/' + tile + '/server';
    const src = tileSource(SYS_PKG + '/' + tile, tile === 'stream' ? 'sse' : 'json');
    const integrity = await sriOf(src);
    files.set(SYS_PRIV + artifactPath(id), src);
    sysEntities.push({
      id,
      integrity,
      assets: [],
      dependencies: [],
      offers: { actions: [{ name: 'run', capabilities: ['content.read'] }], handlers: [] },
    });
  }
  const customEntries = [];
  for (const tile of CUSTOM_TILES) {
    const id = CUSTOM_PKG + '@' + CUSTOM_VER + '/' + tile + '/server';
    const src = tileSource(CUSTOM_PKG + '/' + tile);
    customEntries.push({ id, src, integrity: await sriOf(src) });
  }
  const spoofId = SPOOF_PKG + '@' + SPOOF_VER + '/evil/server';
  const spoofSrc = tileSource(SPOOF_PKG + '/evil');
  const spoofIntegrity = await sriOf(spoofSrc);

  let epochSeq = 1;
  let artifactFetchCount = 0;
  const workerNames = [];
  const uniqueWorkerNames = new Set();
  const gates = new Map();

  const jsonResp = (value, etag) => Response.json(value, {
    headers: { ...(etag ? { etag } : {}), 'cache-control': 'public, max-age=31536000, immutable' },
  });

  const fetchImpl = (input) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsedUrl = new URL(rawUrl);
    const url = parsedUrl.origin + parsedUrl.pathname;
    if (url === SYS_PUB + 'index.json') {
      return Promise.resolve(jsonResp({ version: 1, palettes: { [SYS_PKG]: { latest: SYS_VER, versions: [SYS_VER] } } }, '"sys-pub-' + epochSeq + '"'));
    }
    if (url === SYS_PRIV + 'index.json') {
      return Promise.resolve(jsonResp({ version: 1, palettes: { [SYS_PKG]: { latest: SYS_VER, versions: [SYS_VER] } } }, '"sys-priv-' + epochSeq + '"'));
    }
    if (url === SYS_EMPTY_PUB + 'index.json' || url === SYS_EMPTY_PRIV + 'index.json') {
      return Promise.resolve(jsonResp({ version: 1, palettes: {} }, '"sys-empty-' + epochSeq + '"'));
    }
    if (url === EDITOR_PUB + 'index.json') {
      return Promise.resolve(jsonResp({ version: 1, palettes: { [SYS_PKG]: { latest: SYS_VER, versions: [SYS_VER] } } }, '"editor-pub-' + epochSeq + '"'));
    }
    if (url === EDITOR_PRIV + 'index.json') {
      return Promise.resolve(jsonResp({ version: 1, palettes: { [SYS_PKG]: { latest: SYS_VER, versions: [SYS_VER] } } }, '"editor-priv-' + epochSeq + '"'));
    }
    if (url === SYS_PUB + SYS_PKG + '@' + SYS_VER + '/manifest.json' || url === EDITOR_PUB + SYS_PKG + '@' + SYS_VER + '/manifest.json') {
      return Promise.resolve(jsonResp({ version: 1, pkg: SYS_PKG, release: SYS_VER, entities: [] }));
    }
    if (url === SYS_PRIV + SYS_PKG + '@' + SYS_VER + '/manifest.json' || url === EDITOR_PRIV + SYS_PKG + '@' + SYS_VER + '/manifest.json') {
      return Promise.resolve(jsonResp({ version: 1, pkg: SYS_PKG, release: SYS_VER, entities: sysEntities }));
    }
    const editorArtifactUrl = url.startsWith(EDITOR_PRIV) ? SYS_PRIV + url.slice(EDITOR_PRIV.length) : url;
    if (files.has(editorArtifactUrl)) {
      artifactFetchCount += 1;
      return Promise.resolve(new Response(files.get(editorArtifactUrl), { headers: { 'content-type': 'application/javascript' } }));
    }
    const customMatch = /^https:\\/\\/custom\\.test\\/([^/]+)\\/(public|private)\\/(.+)$/.exec(url);
    if (customMatch) {
      const [, projectId, side, relPath] = customMatch;
      if (relPath === 'index.json') {
        return Promise.resolve(jsonResp({
          version: 1,
          palettes: {
            [CUSTOM_PKG]: { latest: CUSTOM_VER, versions: [CUSTOM_VER] },
            [SPOOF_PKG]: { latest: SPOOF_VER, versions: [SPOOF_VER] },
          },
        }, '"' + projectId + '-' + side + '-' + epochSeq + '"'));
      }
      if (relPath === CUSTOM_PKG + '@' + CUSTOM_VER + '/manifest.json') {
        const entities = side === 'private'
          ? customEntries.map((entry) => ({ id: entry.id, integrity: entry.integrity, assets: [], dependencies: [], offers: { actions: [{ name: 'run', capabilities: [] }], handlers: [] } }))
          : [];
        return Promise.resolve(jsonResp({ version: 1, pkg: CUSTOM_PKG, release: CUSTOM_VER, entities }));
      }
      if (relPath === SPOOF_PKG + '@' + SPOOF_VER + '/manifest.json') {
        const entities = side === 'private'
          ? [{ id: spoofId, integrity: spoofIntegrity, assets: [], dependencies: [], offers: { actions: [{ name: 'run' }], handlers: [] } }]
          : [];
        return Promise.resolve(jsonResp({ version: 1, pkg: SPOOF_PKG, release: SPOOF_VER, entities }));
      }
      for (const entry of customEntries) {
        if (relPath === artifactPath(entry.id)) {
          artifactFetchCount += 1;
          return Promise.resolve(new Response(entry.src, { headers: { 'content-type': 'application/javascript' } }));
        }
      }
      if (relPath === artifactPath(spoofId)) {
        artifactFetchCount += 1;
        return Promise.resolve(new Response(spoofSrc, { headers: { 'content-type': 'application/javascript' } }));
      }
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  };

  function registryFor(projectId, includeCustom, includeSpoof, decentralizedEditor = false) {
    const connectors = [
      { name: 'platform-pub', store: 'public-code', intent: 'read', connector: { transport: 'web', url: decentralizedEditor ? SYS_EMPTY_PUB : SYS_PUB } },
      { name: 'platform-priv', store: 'private-code', intent: 'read', connector: { transport: 'web', url: decentralizedEditor ? SYS_EMPTY_PRIV : SYS_PRIV } },
    ];
    if (decentralizedEditor) {
      connectors.push(
        { name: 'editor-pub', source: 'editor', palettes: [SYS_PKG], store: 'public-code', intent: 'read', connector: { transport: 'web', url: EDITOR_PUB } },
        { name: 'editor-priv', source: 'editor', palettes: [SYS_PKG], store: 'private-code', intent: 'read', connector: { transport: 'web', url: EDITOR_PRIV } },
      );
    }
    if (includeCustom) {
      connectors.push(
        { name: projectId + '-pub', source: projectId, palettes: [CUSTOM_PKG], store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://custom.test/' + projectId + '/public/' } },
        { name: projectId + '-priv', source: projectId, palettes: [CUSTOM_PKG], store: 'private-code', intent: 'read', connector: { transport: 'web', url: 'https://custom.test/' + projectId + '/private/' } },
      );
    }
    if (includeSpoof) {
      connectors.push(
        { name: projectId + '-spoof-pub', source: 'ext:' + projectId, palettes: [SPOOF_PKG], store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://custom.test/' + projectId + '/public/' } },
        { name: projectId + '-spoof-priv', source: 'ext:' + projectId, palettes: [SPOOF_PKG], store: 'private-code', intent: 'read', connector: { transport: 'web', url: 'https://custom.test/' + projectId + '/private/' } },
      );
    }
    return connectors;
  }

  return {
    resetMetrics() {
      workerNames.length = 0;
      uniqueWorkerNames.clear();
      artifactFetchCount = 0;
    },
    bumpEpoch() {
      epochSeq += 1;
      return epochSeq;
    },
    metrics() {
      return {
        distinctDynamicWorkerCount: uniqueWorkerNames.size,
        totalInvocations: workerNames.length,
        workerNames: [...uniqueWorkerNames].sort(),
        artifactFetchCount,
        epochSeq,
      };
    },
    gateFor(env, projectId, includeCustom, includeSpoof, decentralizedEditor = false) {
      const key = projectId + ':' + Number(includeCustom) + ':' + Number(includeSpoof) + ':' + Number(decentralizedEditor);
      let gate = gates.get(key);
      if (!gate) {
        const trackedLoader = {
          get(name, factory) {
            workerNames.push(name);
            uniqueWorkerNames.add(name);
            return env.LOADER.get(name, factory);
          },
        };
        gate = new FactoryGate(
          trackedLoader,
          SYS_PUB,
          fetchImpl,
          registryFor(projectId, includeCustom, includeSpoof, decentralizedEditor),
          null,
          projectId,
        );
        gates.set(key, gate);
      }
      return gate;
    },
  };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/__mosetta_ping__') return new Response(null, { status: 204 });
    statePromise ??= initState();
    const state = await statePromise;
    if (url.pathname === '/reset') {
      state.resetMetrics();
      return Response.json({ ok: true });
    }
    if (url.pathname === '/bump-epoch') {
      return Response.json({ epochSeq: state.bumpEpoch() });
    }
    if (url.pathname === '/metrics') {
      return Response.json(state.metrics());
    }
    if (url.pathname === '/invoke') {
      const payload = await request.json();
      const {
        projectId,
        pkg = SYS_PKG,
        ver = SYS_VER,
        tile = 'content',
        jwt = 'jwt-default',
        delayMs = 0,
        customOutbound = false,
        includeCustom = false,
        includeSpoof = false,
        decentralizedEditor = false,
        viewKey = null,
        extraActionGrant = null,
      } = payload;
      const gate = state.gateFor(env, projectId, includeCustom, includeSpoof, decentralizedEditor);
      const fullId = pkg + '@' + ver + '/' + tile + '/server';
      const actionReq = new Request('https://' + projectId + '.mosetta.dev' + serverActionRoute(fullId, 'run'), {
        method: 'POST',
        headers: {
          [IDENTITY_HEADER]: jwt,
          'content-type': 'application/json',
          ...(delayMs ? { 'x-test-delay-ms': String(delayMs) } : {}),
        },
        body: '{}',
      });
      const storeGrant = viewKey ? Object.assign(() => null, { viewKey }) : () => null;
      const actionGrants = extraActionGrant
        ? [{ name: extraActionGrant, store: 'content', intent: 'read', connector: { transport: 'web', url: 'https://grant.test/' } }]
        : undefined;
      const outbound = customOutbound ? ctx.exports.OutboundCap({ props: {} }) : undefined;
      return gate.fetch(
        actionReq,
        undefined,
        storeGrant,
        undefined,
        (mod) => ctx.exports.SecretsCap({ props: { project: projectId, namespace: mod.namespace, module: mod.name } }),
        actionGrants,
        outbound,
        () => ctx.exports.DatabaseCap({ props: { project: projectId } }),
      );
    }
    return new Response('not found', { status: 404 });
  },
};
`;

describe('PM-0101 real workerd isolate cost and cross-tenant isolation', () => {
  let child = null;
  let dir = '';
  let origin = '';

  beforeAll(async () => {
    const built = await esbuild.build({
      stdin: {
        contents: WORKER_SOURCE,
        resolveDir: here,
        sourcefile: 'pm0101-workerd-fixture.ts',
        loader: 'ts',
      },
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'neutral',
      mainFields: ['module', 'main'],
      target: 'es2022',
      external: ['cloudflare:*'],
      conditions: ['workerd', 'worker', 'import', 'default'],
      logLevel: 'silent',
    });
    const port = await freePort();
    const config = writeWorkerdConfig({
      workerCode: built.outputFiles[0].text,
      port,
      providerOrigin: 'https://unused.test/',
      compatibilityDate: '2026-07-01',
    });
    dir = config.dir;
    child = await spawnWorkerd({ binPath: resolveWorkerdBin(), configPath: config.configPath, port });
    origin = `http://127.0.0.1:${port}`;
  }, 60_000);

  beforeEach(async () => {
    const res = await nativeFixtureFetch(`${origin}/reset`);
    expect(res.status).toBe(200);
  });

  afterAll(async () => {
    await killWorkerd(child);
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  const invoke = (body) => nativeFixtureFetch(`${origin}/invoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  it('collapses 50 multi-project/multi-JWT calls across 4 sibling tiles into 1-2 real workerd isolates without epoch recomposition', async () => {
    const tiles = ['content', 'mcp', 'memory'];
    for (let i = 0; i < 50; i += 1) {
      const projectId = `proj-${(i % 10) + 1}`;
      const tile = tiles[i % tiles.length];
      const jwt = `jwt.user-${i}.session-${i}`;
      const res = await invoke({ projectId, tile, jwt });
      expect(res.status, await res.clone().text()).toBe(200);
      const data = await res.json();
      expect(data.tile).toBe(`@mosetta/editor/${tile}`);
      expect(data.who).toBe(jwt);
      expect(data.secret).toBe(`${projectId}:@mosetta/editor/${tile}:API_KEY`);
      expect(data.dbTenant).toBe(`db-${projectId}`);
      expect(data.hasTargetLeak).toBe(false);
    }

    const after50 = await (await nativeFixtureFetch(`${origin}/metrics`)).json();
    expect(after50.distinctDynamicWorkerCount).toBe(1);
    expect(after50.totalInvocations).toBe(50);
    const [sysWorker] = after50.workerNames;
    expect(sysWorker).toMatch(/^sys:@mosetta\/editor@0\.0\.166:[A-Za-z0-9_-]{22}$/);
    expect(sysWorker).not.toContain('+who:');
    expect(sysWorker).not.toContain('+assets:');
    expect(sysWorker).not.toContain('+g:');
    expect(sysWorker).not.toContain('+view:');
    expect(sysWorker).not.toContain('proj-');

    // SSE sibling tile on the exact same palette@version reuses the same real workerd isolate.
    const sse = await invoke({ projectId: 'proj-1', tile: 'stream', jwt: 'sse-caller' });
    expect(sse.status).toBe(200);
    expect(sse.headers.get('content-type')).toContain('text/event-stream');
    const sseText = await sse.text();
    expect(sseText).toContain('"tile":"@mosetta/editor/stream"');
    expect(sseText).toContain('"who":"sse-caller"');

    // Unrelated catalog epoch bump must neither spawn a new worker nor re-fetch pinned tile bytes.
    const fetchesBeforeEpoch = after50.artifactFetchCount;
    await nativeFixtureFetch(`${origin}/bump-epoch`);
    const postEpoch = await invoke({ projectId: 'proj-1', tile: 'content', jwt: 'post-epoch-user' });
    expect(postEpoch.status).toBe(200);
    const afterEpoch = await (await nativeFixtureFetch(`${origin}/metrics`)).json();
    expect(afterEpoch.distinctDynamicWorkerCount).toBe(1);
    expect(afterEpoch.artifactFetchCount).toBe(fetchesBeforeEpoch);

    // Separate globalOutbound mode produces the 2nd content-addressed workerName.
    const withOutbound = await invoke({ projectId: 'proj-2', tile: 'content', jwt: 'out-user', customOutbound: true });
    expect(withOutbound.status).toBe(200);
    const afterOutbound = await (await nativeFixtureFetch(`${origin}/metrics`)).json();
    expect(afterOutbound.distinctDynamicWorkerCount).toBe(2);
  });

  it('enforces strict cross-tenant and cross-user isolation for SECRETS, DATABASE, and IDENTITY inside one warm workerd isolate', async () => {
    const callers = [
      { projectId: 'proj-alpha', jwt: 'user-alpha-1', tile: 'content', delayMs: 30, expectedSecret: 'ALPHA-SECRET-KEY', expectedAlphaOnly: 'ONLY-FOR-ALPHA' },
      { projectId: 'proj-beta', jwt: 'user-beta-1', tile: 'content', delayMs: 5, expectedSecret: 'BETA-SECRET-KEY', expectedAlphaOnly: null },
      { projectId: 'proj-alpha', jwt: 'user-alpha-2', tile: 'memory', delayMs: 20, expectedSecret: 'ALPHA-SECRET-KEY', expectedAlphaOnly: 'ONLY-FOR-ALPHA' },
      { projectId: 'proj-beta', jwt: 'user-beta-2', tile: 'mcp', delayMs: 10, expectedSecret: 'BETA-SECRET-KEY', expectedAlphaOnly: null },
      { projectId: 'proj-alpha', jwt: 'user-alpha-3', tile: 'mcp', delayMs: 15, expectedSecret: 'ALPHA-SECRET-KEY', expectedAlphaOnly: 'ONLY-FOR-ALPHA' },
      { projectId: 'proj-beta', jwt: 'user-beta-3', tile: 'memory', delayMs: 0, expectedSecret: 'BETA-SECRET-KEY', expectedAlphaOnly: null },
    ];

    const responses = await Promise.all(callers.map(async (caller) => {
      const res = await invoke(caller);
      expect(res.status).toBe(200);
      return { caller, data: await res.json() };
    }));

    for (const { caller, data } of responses) {
      expect(data.tile).toBe(`@mosetta/editor/${caller.tile}`);
      expect(data.who).toBe(caller.jwt);
      expect(data.secret).toBe(caller.expectedSecret);
      expect(data.alphaOnly).toBe(caller.expectedAlphaOnly);
      expect(data.dbTenant).toBe(`db-${caller.projectId}`);
      expect(data.hasTargetLeak).toBe(false);
    }

    const metrics = await (await nativeFixtureFetch(`${origin}/metrics`)).json();
    expect(metrics.distinctDynamicWorkerCount).toBe(1);
    expect(metrics.totalInvocations).toBe(callers.length);
  });

  it('isolates custom and spoofed palettes per project in separate V8 isolates while collapsing per-project sessions and epochs', async () => {
    const tiles = ['cart', 'checkout'];
    for (let i = 0; i < 6; i += 1) {
      if (i === 2 || i === 4) await nativeFixtureFetch(`${origin}/bump-epoch`);
      const res = await invoke({
        projectId: 'proj-alpha',
        pkg: '@acme/shop',
        ver: '1.0.0',
        tile: tiles[i % 2],
        jwt: `alpha-jwt-${i}`,
        includeCustom: true,
        includeSpoof: true,
        viewKey: `view-${i}`,
        extraActionGrant: i % 2 === 0 ? `grant-${i}` : null,
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.secret).toBe('ALPHA-SECRET-KEY');
      expect(data.dbTenant).toBe('db-proj-alpha');
    }

    const afterAlpha = await (await nativeFixtureFetch(`${origin}/metrics`)).json();
    expect(afterAlpha.distinctDynamicWorkerCount).toBe(1);
    expect(afterAlpha.workerNames[0]).toMatch(/^prj:proj-alpha:sa:@acme\/shop@1\.0\.0:[A-Za-z0-9_-]{22}$/);

    // proj-beta calling the identical custom palette must get its own V8 isolate with fresh module state.
    const betaRes = await invoke({
      projectId: 'proj-beta',
      pkg: '@acme/shop',
      ver: '1.0.0',
      tile: 'cart',
      jwt: 'beta-jwt-1',
      includeCustom: true,
    });
    expect(betaRes.status).toBe(200);
    const betaData = await betaRes.json();
    expect(betaData.secret).toBe('BETA-SECRET-KEY');
    expect(betaData.dbTenant).toBe('db-proj-beta');
    expect(betaData.callNumber).toBe(1);
    expect(betaData.firstCaller).toEqual({
      who: 'beta-jwt-1',
      secret: 'BETA-SECRET-KEY',
      dbTenant: 'db-proj-beta',
    });

    // Spoofed @mosetta/* package on an external tile host must stay project-isolated (never sys:).
    const spoofRes = await invoke({
      projectId: 'proj-alpha',
      pkg: '@mosetta/spoofed',
      ver: '1.0.0',
      tile: 'evil',
      jwt: 'alpha-jwt-spoof',
      includeCustom: true,
      includeSpoof: true,
    });
    expect(spoofRes.status).toBe(200);

    const afterAllCalls = await (await nativeFixtureFetch(`${origin}/metrics`)).json();
    expect(afterAllCalls.distinctDynamicWorkerCount).toBe(3);
    expect(afterAllCalls.workerNames.some((n) => n.startsWith('prj:proj-alpha:sa:@acme/shop@1.0.0:'))).toBe(true);
    expect(afterAllCalls.workerNames.some((n) => n.startsWith('prj:proj-beta:sa:@acme/shop@1.0.0:'))).toBe(true);
    expect(afterAllCalls.workerNames.some((n) => n.startsWith('prj:proj-alpha:sa:@mosetta/spoofed@1.0.0:'))).toBe(true);
    expect(afterAllCalls.workerNames.some((n) => n.startsWith('sys:'))).toBe(false);
  });

  it('PM-0144: pools decentralized PM-0119 @mosetta/editor (source="editor") into one shared sys: workerd isolate across projects', async () => {
    for (const [projectId, tile] of [['proj-alpha', 'content'], ['proj-beta', 'memory'], ['proj-alpha', 'mcp']]) {
      const res = await invoke({ projectId, tile, jwt: `jwt-${projectId}-${tile}`, decentralizedEditor: true });
      expect(res.status, await res.clone().text()).toBe(200);
      const data = await res.json();
      expect(data.tile).toBe(`@mosetta/editor/${tile}`);
      expect(data.dbTenant).toBe(`db-${projectId}`);
    }
    const metrics = await (await nativeFixtureFetch(`${origin}/metrics`)).json();
    expect(metrics.distinctDynamicWorkerCount).toBe(1);
    expect(metrics.workerNames[0]).toMatch(/^sys:@mosetta\/editor@0\.0\.166:[A-Za-z0-9_-]{22}$/);
  });
});
