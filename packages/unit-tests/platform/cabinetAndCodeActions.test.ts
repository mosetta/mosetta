import { describe, expect, it, vi } from 'vitest';
import codeModule from '../../../apps/api/tiles/code/code.server';
import githubModule from '../../../apps/cabinet/tiles/github/github.server';
import projectsModule from '../../../apps/cabinet/tiles/projects/projects.server';
import siteModule from '../../../apps/cabinet/tiles/site/site.server';
import startModule from '../../../apps/cabinet/tiles/start/start.server';
import { sriOf } from '../../build/src/release.mjs';
import { CODE_IO_BINDING, IDENTITY_HEADER, PUBLISH_TARGET_HEADER } from '../../server-action/src/core/core';
import type { ICallerFetch } from '../../server-action/src/core/core';
import { CODE_IO_ERROR, CODE_IO_META, PLATFORM_BINDING } from '../../server-action/src/server/server';
import type { IServerSide } from '../../server-action/src/server/server';
import { writeTar } from '../../tar/src/tar.mjs';

const encoder = new TextEncoder();
const VALID_UUID = '11111111-2222-4333-8444-555555555555';
const SIGNED_IN_CALLER = { id: 'person-1', login: 'alice', email: 'alice@example.com' };

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

interface IActionResponse {
  readonly status: number;
  readonly body: unknown;
}

async function callAction(
  mod: IServerSide,
  moduleName: string,
  actionName: string,
  input: unknown,
  options: { platform?: ICallerFetch; caller?: Record<string, unknown> | null } = {},
): Promise<IActionResponse> {
  const headers = new Headers({ 'content-type': 'application/json' });
  if (options.caller) headers.set(IDENTITY_HEADER, JSON.stringify(options.caller));
  const request = new Request(`https://cabinet.test/api/server-action/@mosetta/cabinet@1.0.0/${moduleName}/${actionName}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(input),
  });
  const env = options.platform ? { [PLATFORM_BINDING]: options.platform } : {};
  const response = await mod.fetch(request, env);
  return { status: response.status, body: await response.json() };
}

function createPlatformPort(
  handler: (operation: string, payload: unknown) => Response | Promise<Response>,
): { port: ICallerFetch; calls: { operation: string; payload: unknown }[] } {
  const calls: { operation: string; payload: unknown }[] = [];
  const port: ICallerFetch = {
    fetch: vi.fn(async (request: Request) => {
      const operation = new URL(request.url).pathname.replace(/^\//, '');
      const payload: unknown = await request.json();
      calls.push({ operation, payload });
      return handler(operation, payload);
    }),
  };
  return { port, calls };
}

function platformFailure(code: string, status = 502): Response {
  return Response.json({ error: { code } }, { status });
}

function createCodeIoPort(options: { failAction?: string; failStatus?: number; failCode?: string } = {}): {
  port: ICallerFetch;
  store: Map<string, Uint8Array>;
  traces: string[];
  finished: number;
  abandoned: number;
} {
  const store = new Map<string, Uint8Array>();
  const traces: string[] = [];
  const state = { finished: 0, abandoned: 0 };

  const port: ICallerFetch = {
    fetch: vi.fn(async (request: Request) => {
      const url = new URL(request.url);
      const action = url.pathname.replace(/^\//, '');
      const side = url.searchParams.get('side') ?? 'public';
      const key = url.searchParams.get('key') ?? '';
      const fullKey = `${side}/${key}`;

      if (options.failAction && action === options.failAction) {
        return new Response(JSON.stringify({ error: { code: options.failCode ?? 'STORE_UNAVAILABLE' } }), {
          status: options.failStatus ?? 503,
          headers: { 'content-type': 'application/json', [CODE_IO_ERROR]: '1' },
        });
      }

      if (action === 'get' || action === 'conditional') {
        const headers = new Headers();
        if (key === 'releases/bindings/contract/v1.json') headers.set('x-mosetta-release-contract', 'atomic-v1');
        const bytes = store.get(fullKey);
        if (!bytes) return new Response(null, { status: 404, headers });
        headers.set('etag', '"v1"');
        return new Response(bytes.slice(), { status: 200, headers });
      }
      if (action === 'put') {
        const metaRaw = request.headers.get(CODE_IO_META);
        const meta = metaRaw ? JSON.parse(metaRaw) as { ifNoneMatch?: string; ifMatch?: string } : {};
        if (meta.ifNoneMatch === '*' && store.has(fullKey)) return new Response(null, { status: 412 });
        if (meta.ifMatch && (!store.has(fullKey) || meta.ifMatch !== '"v1"')) return new Response(null, { status: 412 });
        store.set(fullKey, new Uint8Array(await request.arrayBuffer()));
        return new Response(null, { status: 200, headers: { etag: '"v1"' } });
      }
      if (action === 'delete') {
        store.delete(fullKey);
        return new Response(null, { status: 204 });
      }
      if (action === 'list') {
        const prefix = `${side}/${key}`;
        const items = [...store.entries()]
          .filter(([k]) => k.startsWith(prefix))
          .map(([k, bytes]) => ({ key: k.slice(`${side}/`.length), size: bytes.byteLength }));
        return Response.json(items);
      }
      if (action === 'trace') {
        traces.push(key);
        return Response.json({ ok: true });
      }
      if (action === 'indexes') {
        const body = JSON.parse(await request.text()) as { public?: string; private?: string };
        if (typeof body.public === 'string') store.set('public/index.json', encoder.encode(body.public));
        if (typeof body.private === 'string') store.set('private/index.json', encoder.encode(body.private));
        return Response.json({ ok: true });
      }
      if (action === 'finish') {
        state.finished += 1;
        return Response.json({ ok: true });
      }
      if (action === 'abandon') {
        state.abandoned += 1;
        return Response.json({ ok: true });
      }
      return new Response(null, { status: 404 });
    }),
  };

  return {
    port,
    store,
    traces,
    get finished() {
      return state.finished;
    },
    get abandoned() {
      return state.abandoned;
    },
  };
}

async function buildPaletteArtifacts(palette = 'demo', body = 'export const x = 1;'): Promise<{
  manifest: Record<string, unknown>;
  tar: Uint8Array<ArrayBuffer>;
}> {
  const key = `${palette}@1.0.0/tile/tile.component.js`;
  const bytes = encoder.encode(body);
  const manifest = {
    catalogs: {
      public: [
        {
          id: `${palette}@1.0.0/distribution`,
          reference: { namespace: palette, type: 'distribution', name: palette, version: '1.0.0' },
          dependencies: [],
          assets: [],
        },
        {
          id: `${palette}@1.0.0/tile/component`,
          reference: { namespace: palette, type: 'component', name: 'tile', version: '1.0.0' },
          dependencies: [],
          assets: [],
          integrity: await sriOf(bytes),
        },
      ],
      private: [],
    },
    files: {
      public: [{ key, size: bytes.byteLength, sha256: await sha256Hex(body) }],
      private: [],
    },
    provenance: { commit: 'abc1234', dirty: false },
  };
  const tar = writeTar([
    { name: 'release.json', data: encoder.encode(JSON.stringify(manifest)) },
    { name: `public/${key}`, data: bytes },
  ]);
  return { manifest, tar };
}

describe('api.code actions', () => {
  it('@action:api.code.plan enforces target auth, validates manifest, plans needed files, and translates store errors', async () => {
    const { manifest } = await buildPaletteArtifacts('demo');
    const targetHeader = JSON.stringify({ name: 'palettes/demo', palette: 'demo' });

    // auth: missing host-injected target header
    const noTarget = await codeModule.fetch(new Request('https://api.test/v1/code/palettes/demo/plan', {
      method: 'POST',
      body: JSON.stringify(manifest),
    }));
    expect(noTarget.status).toBe(403);
    expect(await noTarget.json()).toMatchObject({ ok: false, error: { code: 'NO_TARGET' } });

    // validation: reserved artifact path rejected
    const io = createCodeIoPort();
    const badManifest = {
      catalogs: { public: [], private: [] },
      files: { public: [{ key: 'releases/evil.js', size: 1, sha256: 'a'.repeat(64) }], private: [] },
      provenance: { dirty: false },
    };
    const invalid = await codeModule.fetch(new Request('https://api.test/v1/code/palettes/demo/plan', {
      method: 'POST',
      headers: { [PUBLISH_TARGET_HEADER]: targetHeader },
      body: JSON.stringify(badManifest),
    }), { [CODE_IO_BINDING]: io.port });
    expect(invalid.status).toBe(409);
    expect(await invalid.json()).toMatchObject({ ok: false, refused: expect.stringContaining('reserved artifact path') });

    // happy: valid manifest returns plan
    const ok = await codeModule.fetch(new Request('https://api.test/v1/code/palettes/demo/plan', {
      method: 'POST',
      headers: { [PUBLISH_TARGET_HEADER]: targetHeader },
      body: JSON.stringify(manifest),
    }), { [CODE_IO_BINDING]: io.port });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, target: 'palettes/demo' });

    // error: missing CODE_IO binding and upstream CodeIoRefused
    const noStores = await codeModule.fetch(new Request('https://api.test/v1/code/palettes/demo/plan', {
      method: 'POST',
      headers: { [PUBLISH_TARGET_HEADER]: targetHeader },
      body: JSON.stringify(manifest),
    }), {});
    expect(noStores.status).toBe(500);
    expect(await noStores.json()).toMatchObject({ ok: false, error: { code: 'TARGET_NOT_GRANTED' } });

    const failingIo = createCodeIoPort({ failAction: 'get', failStatus: 503, failCode: 'STORE_DOWN' });
    const failed = await codeModule.fetch(new Request('https://api.test/v1/code/palettes/demo/plan', {
      method: 'POST',
      headers: { [PUBLISH_TARGET_HEADER]: targetHeader },
      body: JSON.stringify(manifest),
    }), { [CODE_IO_BINDING]: failingIo.port });
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({ ok: false, error: { code: 'STORE_DOWN' } });
  });

  it('@action:api.code.push enforces target auth, validates tar and clean provenance, publishes release, and handles errors', async () => {
    const { tar } = await buildPaletteArtifacts('demo');
    const targetHeader = JSON.stringify({ name: 'palettes/demo', palette: 'demo', requireClean: true });

    // auth: malformed target header
    const noTarget = await codeModule.fetch(new Request('https://api.test/v1/code/palettes/demo/push', {
      method: 'POST',
      headers: { [PUBLISH_TARGET_HEADER]: '{bad' },
      body: tar,
    }));
    expect(noTarget.status).toBe(403);

    // validation: tar missing release.json
    const io = createCodeIoPort();
    const badTar = writeTar([{ name: 'public/orphan.js', data: encoder.encode('x') }]);
    const invalid = await codeModule.fetch(new Request('https://api.test/v1/code/palettes/demo/push', {
      method: 'POST',
      headers: { [PUBLISH_TARGET_HEADER]: targetHeader },
      body: badTar,
    }), { [CODE_IO_BINDING]: io.port });
    expect(invalid.status).toBe(409);
    expect(await invalid.json()).toMatchObject({ ok: false, refused: expect.stringContaining('release.json') });

    // happy: publishes artifacts, writes trace, and finishes session
    const ok = await codeModule.fetch(new Request('https://api.test/v1/code/palettes/demo/push', {
      method: 'POST',
      headers: { [PUBLISH_TARGET_HEADER]: targetHeader, [IDENTITY_HEADER]: JSON.stringify(SIGNED_IN_CALLER) },
      body: tar,
    }), { [CODE_IO_BINDING]: io.port });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, traced: true, release: { target: 'palettes/demo' } });
    expect(io.traces).toHaveLength(1);
    expect(io.finished).toBe(1);

    // error: store put failure abandons session and surfaces CodeIoRefused
    const failingIo = createCodeIoPort({ failAction: 'put', failStatus: 502, failCode: 'WRITE_REFUSED' });
    const failed = await codeModule.fetch(new Request('https://api.test/v1/code/palettes/demo/push', {
      method: 'POST',
      headers: { [PUBLISH_TARGET_HEADER]: targetHeader },
      body: tar,
    }), { [CODE_IO_BINDING]: failingIo.port });
    expect(failed.status).toBe(502);
    expect(await failed.json()).toMatchObject({ ok: false, error: { code: 'WRITE_REFUSED' } });
    expect(failingIo.abandoned).toBe(1);
  });

  it('@action:api.code.draft enforces target auth, validates palette target and tar, publishes draft, and handles errors', async () => {
    const { tar } = await buildPaletteArtifacts('demo');
    const paletteHeader = JSON.stringify({ name: 'palettes/demo', palette: 'demo' });

    // auth: missing target header
    const noTarget = await codeModule.fetch(new Request('https://api.test/v1/code/palettes/demo/draft', {
      method: 'POST',
      body: tar,
    }));
    expect(noTarget.status).toBe(403);

    // validation: non-palette target refused
    const io = createCodeIoPort();
    const nonPalette = await codeModule.fetch(new Request('https://api.test/v1/code/platform/draft', {
      method: 'POST',
      headers: { [PUBLISH_TARGET_HEADER]: JSON.stringify({ name: 'platform' }) },
      body: tar,
    }), { [CODE_IO_BINDING]: io.port });
    expect(nonPalette.status).toBe(409);
    expect(await nonPalette.json()).toMatchObject({ ok: false, refused: expect.stringContaining('no tile palette') });

    // happy: publishes draft and finishes session
    const ok = await codeModule.fetch(new Request('https://api.test/v1/code/palettes/demo/draft', {
      method: 'POST',
      headers: { [PUBLISH_TARGET_HEADER]: paletteHeader, [IDENTITY_HEADER]: JSON.stringify(SIGNED_IN_CALLER) },
      body: tar,
    }), { [CODE_IO_BINDING]: io.port });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true });
    expect(io.finished).toBe(1);

    // error: store failure during draft publish
    const failingIo = createCodeIoPort({ failAction: 'put', failStatus: 503, failCode: 'DRAFT_STORE_DOWN' });
    const failed = await codeModule.fetch(new Request('https://api.test/v1/code/palettes/demo/draft', {
      method: 'POST',
      headers: { [PUBLISH_TARGET_HEADER]: paletteHeader },
      body: tar,
    }), { [CODE_IO_BINDING]: failingIo.port });
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({ ok: false, error: { code: 'DRAFT_STORE_DOWN' } });
  });

  it('@action:api.code.drafts enforces target auth, handles non-palette targets, lists drafts, and surfaces store errors', async () => {
    const paletteHeader = JSON.stringify({ name: 'palettes/demo', palette: 'demo' });

    // auth: missing target header
    const noTarget = await codeModule.fetch(new Request('https://api.test/v1/code/palettes/demo/drafts', {
      method: 'POST',
    }));
    expect(noTarget.status).toBe(403);

    // validation: non-palette target returns empty list safely
    const io = createCodeIoPort();
    const nonPalette = await codeModule.fetch(new Request('https://api.test/v1/code/platform/drafts', {
      method: 'POST',
      headers: { [PUBLISH_TARGET_HEADER]: JSON.stringify({ name: 'platform' }) },
    }), { [CODE_IO_BINDING]: io.port });
    expect(nonPalette.status).toBe(200);
    expect(await nonPalette.json()).toEqual({ ok: true, drafts: [] });

    // happy: returns published drafts for palette
    const { tar } = await buildPaletteArtifacts('demo');
    await codeModule.fetch(new Request('https://api.test/v1/code/palettes/demo/draft', {
      method: 'POST',
      headers: { [PUBLISH_TARGET_HEADER]: paletteHeader },
      body: tar,
    }), { [CODE_IO_BINDING]: io.port });
    const listed = await codeModule.fetch(new Request('https://api.test/v1/code/palettes/demo/drafts', {
      method: 'POST',
      headers: { [PUBLISH_TARGET_HEADER]: paletteHeader },
    }), { [CODE_IO_BINDING]: io.port });
    expect(listed.status).toBe(200);
    const listedBody = await listed.json() as { ok: boolean; drafts: unknown[] };
    expect(listedBody.ok).toBe(true);
    expect(listedBody.drafts).toHaveLength(1);

    // error: store failure during drafts lookup
    const failingIo = createCodeIoPort({ failAction: 'get', failStatus: 503, failCode: 'LIST_FAILED' });
    const failed = await codeModule.fetch(new Request('https://api.test/v1/code/palettes/demo/drafts', {
      method: 'POST',
      headers: { [PUBLISH_TARGET_HEADER]: paletteHeader },
    }), { [CODE_IO_BINDING]: failingIo.port });
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({ ok: false, error: { code: 'LIST_FAILED' } });
  });
});

describe('cabinet.github actions', () => {
  it('@action:cabinet.github.status covers auth, validation, happy path, and platform errors', async () => {
    // auth: missing platform binding / sign-in required
    const noPort = await callAction(githubModule, 'github', 'githubStatus', {});
    expect(noPort.status).toBe(500);
    expect(noPort.body).toMatchObject({ error: { code: 'SERVER_ACTION_FAILED' } });

    const signIn = createPlatformPort(() => platformFailure('SIGN_IN_REQUIRED', 401));
    const unauth = await callAction(githubModule, 'github', 'githubStatus', {}, { platform: signIn.port });
    expect(unauth.status).toBe(500);
    expect(unauth.body).toMatchObject({ error: { code: 'SERVER_ACTION_FAILED' } });

    // validation: non-object input rejected
    const { port, calls } = createPlatformPort(() => Response.json({ configured: true, installations: 2, install: 'https://github.com/apps/mosetta' }));
    const invalid = await callAction(githubModule, 'github', 'githubStatus', 'not-an-object', { platform: port });
    expect(invalid.status).toBe(400);
    expect(invalid.body).toMatchObject({ error: { code: 'SERVER_ACTION_VALIDATION' } });

    // happy: forwards to github/status
    const ok = await callAction(githubModule, 'github', 'githubStatus', {}, { platform: port });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ configured: true, installations: 2, install: 'https://github.com/apps/mosetta' });
    expect(calls.map((c) => c.operation)).toEqual(['github/status']);

    // error: upstream error propagated
    const broken = createPlatformPort(() => platformFailure('GITHUB_UNAVAILABLE', 503));
    const err = await callAction(githubModule, 'github', 'githubStatus', {}, { platform: broken.port });
    expect(err.status).toBe(500);
    expect(err.body).toMatchObject({ error: { code: 'SERVER_ACTION_FAILED' } });
  });

  it('@action:cabinet.github.repositories covers auth, validation, happy path, and platform errors', async () => {
    const noPort = await callAction(githubModule, 'github', 'githubRepositories', {});
    expect(noPort.status).toBe(500);

    const { port, calls } = createPlatformPort(() => Response.json([
      { defaultBranch: 'main', fullName: 'alice/site', installationId: 7, private: true, description: 'Site' },
    ]));
    const invalid = await callAction(githubModule, 'github', 'githubRepositories', 42, { platform: port });
    expect(invalid.status).toBe(400);

    const ok = await callAction(githubModule, 'github', 'githubRepositories', {}, { platform: port });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({
      repositories: [{ defaultBranch: 'main', fullName: 'alice/site', installationId: 7, private: true, description: 'Site' }],
    });
    expect(calls[0]?.operation).toBe('github/repositories');

    const broken = createPlatformPort(() => platformFailure('GITHUB_RATE_LIMIT', 429));
    const err = await callAction(githubModule, 'github', 'githubRepositories', {}, { platform: broken.port });
    expect(err.status).toBe(500);
    expect(err.body).toMatchObject({ error: { code: 'SERVER_ACTION_FAILED' } });
  });

  it('@action:cabinet.github.go covers auth, validation, happy path, and platform errors', async () => {
    const payload = { step: 'connect', back: '/projects', state: null };
    const noPort = await callAction(githubModule, 'github', 'githubGo', payload);
    expect(noPort.status).toBe(500);

    const { port, calls } = createPlatformPort(() => Response.json({ ok: true, to: 'https://github.com/login/oauth/authorize' }));
    const invalid = await callAction(githubModule, 'github', 'githubGo', { step: 'invalid-step', back: null, state: null }, { platform: port });
    expect(invalid.status).toBe(400);
    expect(invalid.body).toMatchObject({ error: { code: 'SERVER_ACTION_VALIDATION' } });

    const ok = await callAction(githubModule, 'github', 'githubGo', payload, { platform: port });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ ok: true, to: 'https://github.com/login/oauth/authorize' });
    expect(calls[0]).toEqual({ operation: 'github/go', payload });

    const broken = createPlatformPort(() => platformFailure('SIGN_IN_REQUIRED', 401));
    const err = await callAction(githubModule, 'github', 'githubGo', payload, { platform: broken.port });
    expect(err.status).toBe(500);
    expect(err.body).toMatchObject({ error: { code: 'SERVER_ACTION_FAILED' } });
  });

  it('@action:cabinet.github.done covers auth, validation, happy path, and platform errors', async () => {
    const payload = { code: 'oauth-code', state: 'opaque-state', setupAction: 'install' };
    const noPort = await callAction(githubModule, 'github', 'githubDone', payload);
    expect(noPort.status).toBe(500);

    const { port, calls } = createPlatformPort(() => Response.json({ ok: true, to: '/projects' }));
    const invalid = await callAction(githubModule, 'github', 'githubDone', { code: 123, state: null, setupAction: null }, { platform: port });
    expect(invalid.status).toBe(400);

    const ok = await callAction(githubModule, 'github', 'githubDone', payload, { platform: port });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ ok: true, to: '/projects' });
    expect(calls[0]).toEqual({ operation: 'github/done', payload });

    const broken = createPlatformPort(() => platformFailure('BAD_STATE', 400));
    const err = await callAction(githubModule, 'github', 'githubDone', payload, { platform: broken.port });
    expect(err.status).toBe(500);
    expect(err.body).toMatchObject({ error: { code: 'SERVER_ACTION_FAILED' } });
  });
});

describe('cabinet.projects actions', () => {
  it('@action:cabinet.projects.my-account covers sign-in check, strict validation, happy path, and registry error', async () => {
    // auth: missing platform returns SIGN_IN_REQUIRED
    const noPort = await callAction(projectsModule, 'projects', 'myAccount', {});
    expect(noPort.status).toBe(200);
    expect(noPort.body).toMatchObject({ ok: false, code: 'SIGN_IN_REQUIRED' });

    // validation: strict empty object rejects extra keys
    const account = { id: 'p1', login: 'alice', limit: 3, owned: 1, projectsDomain: 'mosetta.dev', projects: [], distributions: [] };
    const { port } = createPlatformPort(() => Response.json(account));
    const invalid = await callAction(projectsModule, 'projects', 'myAccount', { extra: true }, { platform: port });
    expect(invalid.status).toBe(400);

    // happy: returns account payload
    const ok = await callAction(projectsModule, 'projects', 'myAccount', {}, { platform: port });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ ok: true, account });

    // error: non-auth platform failure maps to REGISTRY_FAILED
    const broken = createPlatformPort(() => platformFailure('DB_TIMEOUT', 503));
    const err = await callAction(projectsModule, 'projects', 'myAccount', {}, { platform: broken.port });
    expect(err.status).toBe(200);
    expect(err.body).toMatchObject({ ok: false, code: 'REGISTRY_FAILED' });
  });

  it('@action:cabinet.projects.create-site covers sign-in check, validation, happy path, and platform error', async () => {
    const payload = { requestId: VALID_UUID, subdomain: 'alpha-site' };
    const noPort = await callAction(projectsModule, 'projects', 'createSite', payload);
    expect(noPort.status).toBe(200);
    expect(noPort.body).toMatchObject({ ok: false, code: 'SIGN_IN_REQUIRED' });

    const { port, calls } = createPlatformPort(() => Response.json({ id: 'site-1', subdomain: 'alpha-site', host: 'alpha-site.mosetta.dev' }));
    const invalid = await callAction(projectsModule, 'projects', 'createSite', { requestId: 'not-a-uuid', subdomain: '' }, { platform: port });
    expect(invalid.status).toBe(400);

    const ok = await callAction(projectsModule, 'projects', 'createSite', payload, { platform: port });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ ok: true, id: 'site-1', subdomain: 'alpha-site', host: 'alpha-site.mosetta.dev' });
    expect(calls[0]).toEqual({ operation: 'create', payload });

    const broken = createPlatformPort(() => platformFailure('SUBDOMAIN_TAKEN', 409));
    const err = await callAction(projectsModule, 'projects', 'createSite', payload, { platform: broken.port });
    expect(err.status).toBe(200);
    expect(err.body).toMatchObject({ ok: false, code: 'SUBDOMAIN_TAKEN' });
  });

  it('@action:cabinet.projects.remove-site covers sign-in check, validation, happy path, and platform error', async () => {
    const payload = { id: 'site-1', confirm: 'alpha-site' };
    const noPort = await callAction(projectsModule, 'projects', 'removeSite', payload);
    expect(noPort.status).toBe(200);
    expect(noPort.body).toMatchObject({ ok: false, code: 'SIGN_IN_REQUIRED' });

    const { port, calls } = createPlatformPort(() => Response.json({ ok: true }));
    const invalid = await callAction(projectsModule, 'projects', 'removeSite', { id: '', confirm: 'alpha-site', extra: 1 }, { platform: port });
    expect(invalid.status).toBe(400);

    const ok = await callAction(projectsModule, 'projects', 'removeSite', payload, { platform: port });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ ok: true });
    expect(calls[0]).toEqual({ operation: 'remove', payload });

    const broken = createPlatformPort(() => platformFailure('CONFIRM_MISMATCH', 400));
    const err = await callAction(projectsModule, 'projects', 'removeSite', payload, { platform: broken.port });
    expect(err.status).toBe(200);
    expect(err.body).toMatchObject({ ok: false, code: 'CONFIRM_MISMATCH' });
  });
});

describe('cabinet.site actions', () => {
  it('@action:cabinet.site.icon covers caller authorize, validation, happy path, and structured error', async () => {
    const payload = { id: 'site-1', svg: '<svg xmlns="http://www.w3.org/2000/svg"/>' };
    const { port, calls } = createPlatformPort(() => Response.json({ icon: '/icons/abc123456789.svg' }));

    // auth: anonymous caller rejected by authorize()
    const unauth = await callAction(siteModule, 'site', 'siteIcon', payload, { platform: port });
    expect(unauth.status).toBe(401);
    expect(unauth.body).toMatchObject({ error: { code: 'SERVER_ACTION_UNAUTHORIZED' } });

    // validation: empty id rejected
    const invalid = await callAction(siteModule, 'site', 'siteIcon', { id: '' }, { platform: port, caller: SIGNED_IN_CALLER });
    expect(invalid.status).toBe(400);

    // happy: forwards to site-icon and returns ok icon pointer
    const ok = await callAction(siteModule, 'site', 'siteIcon', payload, { platform: port, caller: SIGNED_IN_CALLER });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ ok: true, icon: '/icons/abc123456789.svg' });
    expect(calls[0]).toEqual({ operation: 'site-icon', payload: { projectId: 'site-1', svg: payload.svg } });

    // error: missing platform throws PLATFORM_UNAVAILABLE, and platform failure maps to NOT_SET
    const noPort = await callAction(siteModule, 'site', 'siteIcon', payload, { caller: SIGNED_IN_CALLER });
    expect(noPort.status).toBe(500);
    expect(noPort.body).toMatchObject({ error: { code: 'SERVER_ACTION_FAILED' } });

    const broken = createPlatformPort(() => platformFailure('ICON_FAILED', 503));
    const err = await callAction(siteModule, 'site', 'siteIcon', payload, { platform: broken.port, caller: SIGNED_IN_CALLER });
    expect(err.status).toBe(200);
    expect(err.body).toMatchObject({ ok: false, code: 'NOT_SET' });
  });
});

describe('cabinet.start actions', () => {
  it('@action:cabinet.start.scout covers auth, validation, happy path, and platform error', async () => {
    const payload = { url: 'https://example.com' };
    const noPort = await callAction(startModule, 'start', 'scout', payload);
    expect(noPort.status).toBe(500);

    const { port, calls } = createPlatformPort(() => Response.json({ url: 'https://example.com', title: 'Example' }));
    const invalid = await callAction(startModule, 'start', 'scout', { url: '' }, { platform: port });
    expect(invalid.status).toBe(400);

    const ok = await callAction(startModule, 'start', 'scout', payload, { platform: port });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ url: 'https://example.com', title: 'Example' });
    expect(calls[0]).toEqual({ operation: 'start/scout', payload });

    const broken = createPlatformPort(() => platformFailure('SCOUT_FAILED', 502));
    const err = await callAction(startModule, 'start', 'scout', payload, { platform: broken.port });
    expect(err.status).toBe(500);
    expect(err.body).toMatchObject({ error: { code: 'SERVER_ACTION_FAILED' } });
  });

  it('@action:cabinet.start.look covers auth, validation, happy path, and platform error', async () => {
    const payload = { url: 'https://example.com' };
    const noPort = await callAction(startModule, 'start', 'look', payload);
    expect(noPort.status).toBe(500);

    const { port, calls } = createPlatformPort(() => Response.json({ picture: 'data:image/jpeg;base64,AA==' }));
    const invalid = await callAction(startModule, 'start', 'look', { url: '' }, { platform: port });
    expect(invalid.status).toBe(400);

    const ok = await callAction(startModule, 'start', 'look', payload, { platform: port });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ picture: 'data:image/jpeg;base64,AA==' });
    expect(calls[0]).toEqual({ operation: 'start/look', payload });

    const broken = createPlatformPort(() => platformFailure('LOOK_FAILED', 503));
    const err = await callAction(startModule, 'start', 'look', payload, { platform: broken.port });
    expect(err.status).toBe(500);
    expect(err.body).toMatchObject({ error: { code: 'SERVER_ACTION_FAILED' } });
  });

  it('@action:cabinet.start.transcribe covers auth, validation, happy path, and platform error', async () => {
    const payload = { audio: 'UklGRg==' };
    const noPort = await callAction(startModule, 'start', 'transcribe', payload);
    expect(noPort.status).toBe(500);

    const { port, calls } = createPlatformPort(() => Response.json({ text: 'Build a bakery site', language: 'en' }));
    const invalid = await callAction(startModule, 'start', 'transcribe', { audio: '' }, { platform: port });
    expect(invalid.status).toBe(400);

    const ok = await callAction(startModule, 'start', 'transcribe', payload, { platform: port });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ text: 'Build a bakery site', language: 'en' });
    expect(calls[0]).toEqual({ operation: 'start/transcribe', payload });

    const broken = createPlatformPort(() => platformFailure('TRANSCRIBE_FAILED', 503));
    const err = await callAction(startModule, 'start', 'transcribe', payload, { platform: broken.port });
    expect(err.status).toBe(500);
    expect(err.body).toMatchObject({ error: { code: 'SERVER_ACTION_FAILED' } });
  });

  it('@action:cabinet.start.next-question covers auth, validation, happy path, and platform error', async () => {
    const payload = {
      answers: [{ question: 'What is it?', answer: 'A bakery', extraField: 'stripped' }],
      facts: null,
      asked: 1,
      language: 'en',
      role: 'owner',
    };
    const noPort = await callAction(startModule, 'start', 'nextQuestion', payload);
    expect(noPort.status).toBe(500);

    const { port, calls } = createPlatformPort(() => Response.json({ done: true }));
    const invalid = await callAction(startModule, 'start', 'nextQuestion', { ...payload, asked: -1 }, { platform: port });
    expect(invalid.status).toBe(400);

    const ok = await callAction(startModule, 'start', 'nextQuestion', payload, { platform: port });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ done: true });
    expect(calls[0]).toEqual({
      operation: 'start/nextQuestion',
      payload: {
        answers: [{ question: 'What is it?', answer: 'A bakery' }],
        facts: null,
        asked: 1,
        language: 'en',
        role: 'owner',
      },
    });

    const broken = createPlatformPort(() => platformFailure('MODEL_FAILED', 503));
    const err = await callAction(startModule, 'start', 'nextQuestion', payload, { platform: broken.port });
    expect(err.status).toBe(500);
    expect(err.body).toMatchObject({ error: { code: 'SERVER_ACTION_FAILED' } });
  });

  it('@action:cabinet.start.understand covers auth, validation, happy path, and platform error', async () => {
    const payload = { wish: 'Make a portfolio for my studio' };
    const noPort = await callAction(startModule, 'start', 'understand', payload);
    expect(noPort.status).toBe(500);

    const { port, calls } = createPlatformPort(() => Response.json({ language: 'en', from: null, kind: 'portfolio' }));
    const invalid = await callAction(startModule, 'start', 'understand', { wish: '' }, { platform: port });
    expect(invalid.status).toBe(400);

    const ok = await callAction(startModule, 'start', 'understand', payload, { platform: port });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ language: 'en', from: null, kind: 'portfolio' });
    expect(calls[0]).toEqual({ operation: 'start/understand', payload });

    const broken = createPlatformPort(() => platformFailure('UNDERSTAND_FAILED', 503));
    const err = await callAction(startModule, 'start', 'understand', payload, { platform: broken.port });
    expect(err.status).toBe(500);
    expect(err.body).toMatchObject({ error: { code: 'SERVER_ACTION_FAILED' } });
  });

  it('@action:cabinet.start.plan covers auth, validation, happy path, and platform error', async () => {
    const payload = {
      answers: [{ question: 'Goal?', answer: 'Bookings' }],
      facts: null,
      about: 'A small bakery',
      language: 'en',
      role: 'owner',
      from: null,
    };
    const noPort = await callAction(startModule, 'start', 'plan', payload);
    expect(noPort.status).toBe(500);

    const { port, calls } = createPlatformPort(() => Response.json({ plan: { title: 'Bakery', pages: ['Home'] } }));
    const invalid = await callAction(startModule, 'start', 'plan', { ...payload, facts: ['not-an-object'] }, { platform: port });
    expect(invalid.status).toBe(400);

    const ok = await callAction(startModule, 'start', 'plan', payload, { platform: port });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ plan: { title: 'Bakery', pages: ['Home'] } });
    expect(calls[0]?.operation).toBe('start/plan');

    const broken = createPlatformPort(() => platformFailure('PLAN_FAILED', 503));
    const err = await callAction(startModule, 'start', 'plan', payload, { platform: broken.port });
    expect(err.status).toBe(500);
    expect(err.body).toMatchObject({ error: { code: 'SERVER_ACTION_FAILED' } });
  });

  it('@action:cabinet.start.move-in covers auth, validation, happy path, and structured platform error', async () => {
    const payload = { requestId: VALID_UUID, subdomain: 'fresh-bakery', onboarding: { wish: 'Bakery' } };

    // auth: missing platform returns structured PLATFORM_UNAVAILABLE
    const noPort = await callAction(startModule, 'start', 'moveIn', payload);
    expect(noPort.status).toBe(200);
    expect(noPort.body).toMatchObject({ ok: false, code: 'PLATFORM_UNAVAILABLE' });

    const { port, calls } = createPlatformPort(() => Response.json({
      id: 'site-2',
      host: 'fresh-bakery.mosetta.dev',
      workbench: 'https://fresh-bakery.mosetta.dev/workbench',
      onboarding: true,
    }));
    const invalid = await callAction(startModule, 'start', 'moveIn', { ...payload, requestId: 'bad-id' }, { platform: port });
    expect(invalid.status).toBe(400);

    const ok = await callAction(startModule, 'start', 'moveIn', payload, { platform: port });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({
      ok: true,
      id: 'site-2',
      host: 'fresh-bakery.mosetta.dev',
      workbench: 'https://fresh-bakery.mosetta.dev/workbench',
      onboarding: true,
    });
    expect(calls[0]).toEqual({ operation: 'move-in', payload });

    const broken = createPlatformPort(() => platformFailure('QUOTA_EXCEEDED', 403));
    const err = await callAction(startModule, 'start', 'moveIn', payload, { platform: broken.port });
    expect(err.status).toBe(200);
    expect(err.body).toMatchObject({ ok: false, code: 'QUOTA_EXCEEDED' });
  });
});
