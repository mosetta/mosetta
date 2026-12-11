import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MEDIA_LIST_PATH } from '../../content/src/media';
import { McpMediaToolset, McpSiteCaller } from '../../mcp/src/mcp';
import { afterEach, describe, expect, it } from 'vitest';
import {
  contentPull,
  contentPush,
  contentSummaryLines,
  parseContentArgs,
} from '../../cli/src/contentSync.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function makeUuid(n: number): string {
  const hex = n.toString(16).padStart(12, '0');
  return `11111111-2222-4333-8444-${hex}`;
}

interface IMockMediaRecord {
  resourceId: string;
  incarnation: string;
  reference: string;
  scopeId: string;
  name: string;
  type: string;
  size: number;
  sha256: string;
  published: boolean;
  publicUrl?: string;
  bytes: Uint8Array;
}

function createMediaMcpMock(options: { failUploadOnCall?: number } = {}) {
  let seq = 1;
  let uploadCalls = 0;
  const pages = new Map<string, { scopeId: string; live: number | null; liveDoc: unknown; target: Record<string, unknown>; drafts: Map<string, unknown> }>();
  const prefabs = new Map<string, { scopeId: string; live: number | null; liveDoc: unknown; target: Record<string, unknown>; drafts: Map<string, unknown> }>();
  const media = new Map<string, IMockMediaRecord>();
  const tickets = new Map<string, { scopeId: string; name: string; type: string; size: number; sha256: string; bytes?: Uint8Array }>();
  const calls: { name: string; args: Record<string, unknown> }[] = [];

  const storeOf = (kind: string) => (kind === 'prefabs' ? prefabs : pages);

  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    // Presigned PUT target
    if (url.startsWith('https://upload.mock.invalid/')) {
      const ticket = url.slice('https://upload.mock.invalid/'.length);
      const entry = tickets.get(ticket);
      if (!entry) return new Response('missing ticket', { status: 404 });
      uploadCalls += 1;
      if (options.failUploadOnCall && uploadCalls === options.failUploadOnCall) {
        return new Response('simulated network error', { status: 503 });
      }
      const body = init?.body instanceof Uint8Array ? init.body : new Uint8Array(await new Response(init?.body).arrayBuffer());
      entry.bytes = body;
      return new Response(null, { status: 200 });
    }

    // Public CDN GET target
    if (url.startsWith('https://cdn.mock.invalid/')) {
      const refId = url.slice('https://cdn.mock.invalid/'.length);
      const item = [...media.values()].find((m) => m.resourceId === refId && m.published);
      if (!item) return new Response('not found', { status: 404 });
      return new Response(Buffer.from(item.bytes), { status: 200, headers: { 'content-type': item.type } });
    }

    // MCP JSON-RPC endpoint
    const rawBody = typeof init?.body === 'string' ? init.body : '{}';
    const req = JSON.parse(rawBody) as { id: number; params: { name: string; arguments: Record<string, unknown> } };
    const { name, arguments: args } = req.params;
    const str = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback);
    calls.push({ name, args });

    const ok = (result: unknown) => Response.json({
      jsonrpc: '2.0',
      id: req.id,
      result: { content: [{ type: 'text', text: JSON.stringify(result) }] },
    });
    const fail = (message: string) => Response.json({
      jsonrpc: '2.0',
      id: req.id,
      result: { isError: true, content: [{ type: 'text', text: message }] },
    });

    if (name === 'list_pages') {
      const store = storeOf(String(args.kind));
      return ok([...store.entries()].map(([entityName, entry]) => ({
        name: entityName,
        scopeId: entry.scopeId,
        target: entry.target,
        live: entry.live,
      })));
    }
    if (name === 'read_page') {
      const entry = storeOf(String(args.kind)).get(String(args.name));
      if (!entry) return fail('not found');
      return ok({ page: entry.liveDoc, seq: 1 });
    }
    if (name === 'create_prefab' || name === 'create_page') {
      const kind = name === 'create_prefab' ? 'prefabs' : 'pages';
      const entityName = String(args.name);
      const draftId = `d-${seq++}`;
      const target = { resourceId: `${kind}:${entityName}`, incarnation: 'inc-1', accessVersion: 1 };
      const doc = kind === 'prefabs'
        ? { id: entityName, children: args.children ?? [], ...(args.fields ? { fields: args.fields } : {}) }
        : { id: entityName, pattern: args.pattern ?? '/', reference: args.root, children: args.children ?? [] };
      const drafts = new Map<string, unknown>([[draftId, doc]]);
      storeOf(kind).set(entityName, { scopeId: str(args.scopeId, 'common'), live: null, liveDoc: null, target, drafts });
      return ok({ draftId, target, seq: 1 });
    }
    if (name === 'create_draft') {
      const entry = storeOf(String(args.kind)).get(String(args.name));
      if (!entry) return fail('not found');
      const draftId = `d-${seq++}`;
      entry.drafts.set(draftId, entry.liveDoc);
      return ok({ draftId, target: entry.target, seq: 1 });
    }
    if (name === 'save_draft') {
      const entry = storeOf(String(args.kind)).get(String(args.name));
      if (!entry) return fail('not found');
      entry.drafts.set(String(args.draftId), args.page);
      return ok({ target: entry.target, seq: 2 });
    }
    if (name === 'publish_page') {
      const entry = storeOf(String(args.kind)).get(String(args.name));
      if (!entry) return fail('not found');
      const doc = entry.drafts.get(String(args.draftId));
      // Mirror server MediaPublicationGuard: reject publishing if any referenced media is still private!
      const raw = JSON.stringify(doc);
      for (const item of media.values()) {
        if (raw.includes(item.reference) && !item.published) {
          return fail(`media ${item.reference} is still private`);
        }
      }
      entry.live = (entry.live ?? 0) + 1;
      entry.liveDoc = doc;
      return ok({ live: entry.live });
    }
    if (name === 'list_media') {
      const filter = typeof args.sha256 === 'string' ? args.sha256 : null;
      const items = [...media.values()]
        .filter((m) => !filter || m.sha256 === filter)
        .map(({ bytes: _bytes, ...rest }) => rest);
      return ok({ items });
    }
    if (name === 'media_upload_url') {
      const ticket = createHash('sha256').update(`t-${seq++}`).digest('hex');
      tickets.set(ticket, {
        scopeId: str(args.scopeId, 'common'),
        name: str(args.name),
        type: str(args.type),
        size: Number(args.size),
        sha256: str(args.sha256),
      });
      return ok({
        ticket,
        expiresAtMs: Date.now() + 60_000,
        upload: { method: 'PUT', url: `https://upload.mock.invalid/${ticket}`, headers: { 'content-type': String(args.type) } },
      });
    }
    if (name === 'complete_media') {
      const entry = tickets.get(String(args.ticket));
      if (!entry?.bytes) return fail('missing uploaded bytes');
      const resourceId = makeUuid(seq++);
      const incarnation = makeUuid(seq++);
      const reference = `/__mosetta__/media/resource/${resourceId}/${incarnation}`;
      const record: IMockMediaRecord = {
        resourceId,
        incarnation,
        reference,
        scopeId: entry.scopeId,
        name: entry.name,
        type: entry.type,
        size: entry.size,
        sha256: entry.sha256,
        published: false,
        bytes: entry.bytes,
      };
      media.set(reference, record);
      return ok({ resourceId, incarnation, reference, size: entry.size, type: entry.type });
    }
    if (name === 'publish_media') {
      const ref = `/__mosetta__/media/resource/${str(args.resourceId)}/${str(args.incarnation)}`;
      const item = media.get(ref);
      if (!item) return fail('media not found');
      item.published = true;
      item.publicUrl = `https://cdn.mock.invalid/${item.resourceId}`;
      return ok({ url: item.publicUrl });
    }
    if (name === 'read_media') {
      const ref = `/__mosetta__/media/resource/${str(args.resourceId)}/${str(args.incarnation)}`;
      const item = media.get(ref);
      if (!item) return fail('media not found');
      if (item.published) {
        return ok({
          resourceId: item.resourceId,
          incarnation: item.incarnation,
          reference: item.reference,
          published: true,
          publicUrl: item.publicUrl,
        });
      }
      return ok({
        resourceId: item.resourceId,
        incarnation: item.incarnation,
        reference: item.reference,
        published: false,
        type: item.type,
        size: item.size,
        sha256: item.sha256,
        dataBase64: Buffer.from(item.bytes).toString('base64'),
      });
    }
    return fail(`unknown tool ${name}`);
  };

  return { fetchImpl, pages, prefabs, media, calls };
}

function writeLocalProject(root: string, files: {
  media?: Record<string, Uint8Array>;
  pages?: Record<string, Record<string, unknown>>;
  prefabs?: Record<string, Record<string, unknown>>;
}) {
  fs.mkdirSync(path.join(root, '.mosetta'), { recursive: true });
  fs.writeFileSync(path.join(root, '.mosetta/publish.json'), JSON.stringify({
    version: 1,
    targets: { default: { cabinet: 'https://cabinet.mock.invalid', api: 'https://api.mock.invalid', project: 'demo' } },
  }));
  for (const [rel, bytes] of Object.entries(files.media ?? {})) {
    const abs = path.join(root, 'media', rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, bytes);
  }
  for (const [name, doc] of Object.entries(files.pages ?? {})) {
    const dir = path.join(root, 'pages', name);
    fs.mkdirSync(path.join(dir, 'versions'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'page.json'), JSON.stringify({ scopeId: 'common', live: 1, versions: { 1: 'published' } }));
    fs.writeFileSync(path.join(dir, 'versions/1.json'), JSON.stringify(doc));
  }
  for (const [name, doc] of Object.entries(files.prefabs ?? {})) {
    const dir = path.join(root, 'prefabs', name);
    fs.mkdirSync(path.join(dir, 'versions'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'prefab.json'), JSON.stringify({ scopeId: 'common', live: 1, versions: { 1: 'published' } }));
    fs.writeFileSync(path.join(dir, 'versions/1.json'), JSON.stringify(doc));
  }
}

describe('PM-0005 — Bidirectional media sync & MCP read tools', () => {
  it('parses --publish-media flag in parseContentArgs', () => {
    const parsed = parseContentArgs(['content', 'push', '--site', 'demo', '--publish', '--publish-media', '--dry-run', '--overwrite']);
    expect(parsed).toMatchObject({
      sub: 'push',
      site: 'demo',
      publish: true,
      publishMedia: true,
      dryRun: true,
      overwrite: true,
    });
  });

  it('exposes list_media and read_media in McpMediaToolset for both published redirects and private inline bytes', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const pubId = makeUuid(10);
    const pubInc = makeUuid(11);
    const privId = makeUuid(12);
    const privInc = makeUuid(13);

    const caller = new McpSiteCaller(
      {
        projectsDomain: 'mosetta.invalid',
        contentModule: () => Promise.resolve(null),
        sitesOf: () => Promise.resolve([]),
        fetch: (req: Request) => {
          const pathname = new URL(req.url).pathname;
          if (pathname === MEDIA_LIST_PATH) {
            return Promise.resolve(Response.json({ items: [{ resourceId: privId, incarnation: privInc, reference: `/__mosetta__/media/resource/${privId}/${privInc}`, scopeId: 'common', name: 'secret.png', type: 'image/png', size: pngBytes.length, sha256: sha256(pngBytes), published: false }] }));
          }
          if (pathname === `/__mosetta__/media/resource/${pubId}/${pubInc}`) {
            return Promise.resolve(new Response(null, { status: 302, headers: { location: 'https://cdn.invalid/pub.png' } }));
          }
          if (pathname === `/__mosetta__/media/resource/${privId}/${privInc}`) {
            return Promise.resolve(new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } }));
          }
          return Promise.resolve(new Response(null, { status: 403 }));
        },
      },
      { id: 'u1', login: 'dev', name: 'Dev' } as never,
      { authorization: 'Bearer tok' },
    );

    const tools = new Map(new McpMediaToolset(caller).tools().map((t) => [t.name, t]));
    const listed = await tools.get('list_media')!.call({ site: 'demo' }) as { items: unknown[] };
    expect(listed.items).toHaveLength(1);

    const pubRead = await tools.get('read_media')!.call({ site: 'demo', resourceId: pubId, incarnation: pubInc }) as Record<string, unknown>;
    expect(pubRead).toMatchObject({ published: true, publicUrl: 'https://cdn.invalid/pub.png' });

    const privRead = await tools.get('read_media')!.call({ site: 'demo', resourceId: privId, incarnation: privInc }) as Record<string, unknown>;
    expect(privRead).toMatchObject({
      published: false,
      type: 'image/png',
      size: pngBytes.length,
      sha256: sha256(pngBytes),
    });
    expect(Buffer.from(String(privRead.dataBase64), 'base64')).toEqual(Buffer.from(pngBytes));

    await expect(
      tools.get('read_media')!.call({ site: 'demo', resourceId: makeUuid(99), incarnation: makeUuid(98) }),
    ).rejects.toThrow(/not allowed/);
  });

  it('deduplicates shared media across page and prefab, reports dry-run plan, and enforces privacy + conflict guards', async () => {
    const heroBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 10, 20, 30, 40]);
    const pushDir = makeTempDir('mosetta-media-push-');
    writeLocalProject(pushDir, {
      media: { 'hero.png': heroBytes },
      prefabs: {
        header: { id: 'header', children: [{ id: 'logo', reference: '@test/img@1.0.0', settings: { src: '/media/hero.png' } }] },
      },
      pages: {
        home: { id: 'home', pattern: '/', children: [{ id: 'banner', reference: '@test/hero@1.0.0', settings: { image: '/media/hero.png' } }] },
      },
    });

    const mock = createMediaMcpMock();

    // 1. Dry-run with --publish (without --publish-media) reports private-blocking without any uploads/writes
    const dryBlocked = await contentPush(pushDir, {
      publish: true,
      dryRun: true,
      token: 'tok',
      fetchImpl: mock.fetchImpl,
    });
    expect(dryBlocked.media.uploaded).toHaveLength(1);
    expect(dryBlocked.media.privateBlocking).toHaveLength(1);
    expect(dryBlocked.media.rewrites[0].entities).toEqual(['prefabs/header', 'pages/home']);
    expect(mock.media.size).toBe(0);
    expect(mock.pages.size).toBe(0);
    const summaryText = contentSummaryLines('push', dryBlocked).join('\n');
    expect(summaryText).toContain('--publish-media');

    // 2. Real push with --publish WITHOUT --publish-media fails closed (private media NEVER made public silently)
    await expect(contentPush(pushDir, {
      publish: true,
      token: 'tok',
      fetchImpl: mock.fetchImpl,
    })).rejects.toThrow(/private media cannot be made public silently/);
    expect(mock.media.size).toBe(0);

    // 3. Push as drafts (no --publish) uploads hero.png ONCE as private and rewrites BOTH prefab and page
    const draftPush = await contentPush(pushDir, {
      token: 'tok',
      fetchImpl: mock.fetchImpl,
    });
    expect(draftPush.media.uploaded).toHaveLength(1);
    expect(draftPush.media.published).toHaveLength(0);
    expect(mock.media.size).toBe(1);
    const uploadedRef = (draftPush.media.uploaded[0] as { reference: string }).reference;
    expect(mock.media.get(uploadedRef)!.published).toBe(false);
    const pushedPrefabDoc = [...mock.prefabs.get('header')!.drafts.values()][0];
    const pushedPageDoc = [...mock.pages.get('home')!.drafts.values()][0];
    expect(JSON.stringify(pushedPrefabDoc)).toContain(uploadedRef);
    expect(JSON.stringify(pushedPageDoc)).toContain(uploadedRef);

    // 4. Repeat push with --overwrite --publish --publish-media: 0 new uploads (SHA-256 dedup!), explicitly publishes media + pages
    const pubPush = await contentPush(pushDir, {
      overwrite: true,
      publish: true,
      publishMedia: true,
      token: 'tok',
      fetchImpl: mock.fetchImpl,
    });
    expect(pubPush.media.uploaded).toHaveLength(0);
    expect(pubPush.media.reused).toHaveLength(1);
    expect(pubPush.media.published).toHaveLength(1);
    expect(mock.media.size).toBe(1);
    expect(mock.media.get(uploadedRef)!.published).toBe(true);
    expect(mock.pages.get('home')!.live).toBe(1);
    expect(mock.prefabs.get('header')!.live).toBe(1);

    // 5. Modify local hero.png with different bytes -> conflict fails closed without --overwrite (for a new page)
    const modifiedBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 99, 98, 97, 96]);
    fs.writeFileSync(path.join(pushDir, 'media/hero.png'), modifiedBytes);
    writeLocalProject(pushDir, {
      media: { 'hero.png': modifiedBytes },
      pages: {
        about: { id: 'about', pattern: '/about', children: [{ id: 'img', reference: '@test/img@1.0.0', settings: { src: '/media/hero.png' } }] },
      },
    });
    await expect(contentPush(pushDir, {
      token: 'tok',
      fetchImpl: mock.fetchImpl,
    })).rejects.toThrow(/media conflict/);

    // With --overwrite it uploads a new immutable asset without deleting the previous one
    const resolvedConflict = await contentPush(pushDir, {
      overwrite: true,
      token: 'tok',
      fetchImpl: mock.fetchImpl,
    });
    expect(resolvedConflict.media.uploaded).toHaveLength(1);
    expect(mock.media.size).toBe(2);
  });

  it('pulls public and private media, rewrites references, deduplicates by SHA-256, and fails closed on local conflict', async () => {
    const pubBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 1, 1, 1]);
    const privBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2, 2, 2, 2]);
    const mock = createMediaMcpMock();

    const pubId = makeUuid(20);
    const pubInc = makeUuid(21);
    const pubRef = `/__mosetta__/media/resource/${pubId}/${pubInc}`;
    mock.media.set(pubRef, {
      resourceId: pubId,
      incarnation: pubInc,
      reference: pubRef,
      scopeId: 'common',
      name: 'banner.png',
      type: 'image/png',
      size: pubBytes.length,
      sha256: sha256(pubBytes),
      published: true,
      publicUrl: `https://cdn.mock.invalid/${pubId}`,
      bytes: pubBytes,
    });

    const privId = makeUuid(22);
    const privInc = makeUuid(23);
    const privRef = `/__mosetta__/media/resource/${privId}/${privInc}`;
    mock.media.set(privRef, {
      resourceId: privId,
      incarnation: privInc,
      reference: privRef,
      scopeId: 'common',
      name: 'internal.png',
      type: 'image/png',
      size: privBytes.length,
      sha256: sha256(privBytes),
      published: false,
      bytes: privBytes,
    });

    mock.pages.set('home', {
      scopeId: 'common',
      live: 1,
      target: { resourceId: 'pages:home', incarnation: 'inc-1', accessVersion: 1 },
      liveDoc: { id: 'home', pattern: '/', children: [{ id: 'a', settings: { pub: pubRef, priv: privRef } }] },
      drafts: new Map(),
    });

    const pullDir = makeTempDir('mosetta-media-pull-');
    writeLocalProject(pullDir, {
      media: { 'keep-me.png': new Uint8Array([7, 7, 7]) },
    });

    // Dry-run shows downloads, rewrites, and public/private visibility with ZERO writes
    const dry = await contentPull(pullDir, { dryRun: true, token: 'tok', fetchImpl: mock.fetchImpl });
    expect(dry.media.downloaded).toHaveLength(2);
    expect(dry.media.rewrites.map((r: { visibility: string }) => r.visibility).sort()).toEqual(['private', 'public']);
    expect(fs.existsSync(path.join(pullDir, 'media/banner.png'))).toBe(false);

    // Real pull writes both public and private assets and rewrites local JSON references
    const first = await contentPull(pullDir, { token: 'tok', fetchImpl: mock.fetchImpl });
    expect(first.media.downloaded).toHaveLength(2);
    expect(fs.readFileSync(path.join(pullDir, 'media/banner.png'))).toEqual(Buffer.from(pubBytes));
    expect(fs.readFileSync(path.join(pullDir, 'media/internal.png'))).toEqual(Buffer.from(privBytes));
    // Unreferenced local media file is NEVER silently deleted
    expect(fs.existsSync(path.join(pullDir, 'media/keep-me.png'))).toBe(true);
    const pulledDoc = JSON.parse(fs.readFileSync(path.join(pullDir, 'pages/home/versions/1.json'), 'utf8'));
    expect(pulledDoc.children[0].settings).toEqual({ pub: '/media/banner.png', priv: '/media/internal.png' });

    // Re-pull with --overwrite deduplicates matching local SHA-256 (0 downloads!)
    const repeat = await contentPull(pullDir, { overwrite: true, token: 'tok', fetchImpl: mock.fetchImpl });
    expect(repeat.media.downloaded).toHaveLength(0);
    expect(repeat.media.reused).toHaveLength(2);

    // Modify local banner.png -> pull without --overwrite fails closed on local media conflict
    fs.rmSync(path.join(pullDir, 'pages/home'), { recursive: true, force: true });
    fs.writeFileSync(path.join(pullDir, 'media/banner.png'), new Uint8Array([9, 9, 9]));
    await expect(contentPull(pullDir, { token: 'tok', fetchImpl: mock.fetchImpl })).rejects.toThrow(/local media conflict/);

    // With --overwrite replaces local conflicting media cleanly
    const forced = await contentPull(pullDir, { overwrite: true, token: 'tok', fetchImpl: mock.fetchImpl });
    expect(forced.media.downloaded).toHaveLength(1);
    expect(forced.media.downloaded[0].overwritten).toBe(true);
    expect(fs.readFileSync(path.join(pullDir, 'media/banner.png'))).toEqual(Buffer.from(pubBytes));
  });

  it('recovers cleanly on retry after partial upload failure without duplicating already-saved files', async () => {
    const aBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 3, 3, 3]);
    const bBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 4, 4, 4]);
    const dir = makeTempDir('mosetta-media-retry-');
    writeLocalProject(dir, {
      media: { 'a.png': aBytes, 'b.png': bBytes },
      pages: {
        home: { id: 'home', pattern: '/', children: [{ id: 'g', settings: { a: '/media/a.png', b: '/media/b.png' } }] },
      },
    });

    // Fail on 2nd upload PUT
    const mock = createMediaMcpMock({ failUploadOnCall: 2 });
    await expect(contentPush(dir, { token: 'tok', fetchImpl: mock.fetchImpl })).rejects.toThrow(/1 earlier file\(s\) already saved/);
    expect(mock.media.size).toBe(1);

    // Retry succeeds: a.png is reused by SHA-256, only b.png is uploaded
    const retry = await contentPush(dir, { token: 'tok', fetchImpl: mock.fetchImpl });
    expect(retry.media.reused).toHaveLength(1);
    expect(retry.media.uploaded).toHaveLength(1);
    expect(retry.media.uploaded[0].rel).toBe('b.png');
    expect(mock.media.size).toBe(2);
  });
});
