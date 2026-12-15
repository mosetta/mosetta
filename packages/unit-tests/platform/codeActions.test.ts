import { describe, expect, it, vi } from 'vitest';
import codeModule from '../../../apps/api/tiles/code/code.server';
import { sriOf } from '../../build/src/release.mjs';
import { CODE_IO_BINDING, IDENTITY_HEADER, PUBLISH_TARGET_HEADER } from '../../server-action/src/core/core';
import type { ICallerFetch } from '../../server-action/src/core/core';
import { CODE_IO_ERROR, CODE_IO_META } from '../../server-action/src/server/server';
import { writeTar } from '../../tar/src/tar.mjs';

const encoder = new TextEncoder();
const SIGNED_IN_CALLER = { id: 'person-1', login: 'alice', email: 'alice@example.com' };

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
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
