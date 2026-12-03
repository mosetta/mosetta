import { describe, expect, it } from 'vitest';
import { contentBlobOf, MANIFEST_PATH } from '../src/manifest';
import { PublishedContentCapability } from '../src/publishedCapability';
import { CapabilityError } from '@mosetta/stores';
import type { IStoreCapability } from '@mosetta/stores';

function fixture() {
  const homeBlob = contentBlobOf({ id: 'home', pattern: '/' });
  const cardBlob = contentBlobOf({ root: { id: 'card' } });
  const orphanBlob = contentBlobOf({ text: 'unpublished orphan' });
  const draftBlob = contentBlobOf({ text: 'private draft' });
  const documents: Record<string, unknown> = {
    [MANIFEST_PATH]: {
      version: 1,
      revision: 3,
      generation: '3-abc',
      config: { namespace: 'example' },
      icon: { tag: 'abc123', type: 'image/png' },
      routes: [{ pattern: '/', name: 'home', rev: 2, blob: homeBlob.key }],
      gone: ['/old'],
      prefabs: { card: { rev: 1, blob: cardBlob.key, type: 'unit' } },
      roots: { v: 1, pages: {}, prefabs: {} },
    },
    [homeBlob.key]: { id: 'home', pattern: '/' },
    [cardBlob.key]: { root: { id: 'card' } },
    [orphanBlob.key]: { text: 'unpublished orphan' },
    [draftBlob.key]: { text: 'private draft' },
    'icons/abc123.json': { type: 'image/png', data: 'ok' },
    'icons/unreferenced.json': { type: 'image/png', data: 'hidden' },
    'notes.json': { text: 'private notes' },
    'conversations/alice/index.json': { title: 'private conversation' },
    'pages/home/page.json': { scopeId: 'blog', accessVersion: 4, live: 2, versions: { 2: 'published' } },
    'pages/home/drafts/draft-secret.json': { text: 'private draft' },
  };
  const calls: string[] = [];
  const failures = new Map<string, number>();
  const raw: IStoreCapability = {
    get: (key) => {
      calls.push(`get ${key}`);
      return Promise.resolve(failures.has(key) ? new Response(null, { status: failures.get(key) })
        : key in documents ? Response.json(documents[key], { headers: { etag: 'raw-etag' } }) : new Response(null, { status: 404 }));
    },
    conditionalGet: (key) => {
      calls.push(`cget ${key}`);
      return Promise.resolve(new Response(null, { status: 304, headers: { etag: 'raw-etag' } }));
    },
    list: (prefix) => {
      calls.push(`list ${prefix}`);
      return Promise.resolve(Object.keys(documents).filter((key) => key.startsWith(prefix)).map((key) => ({ key, size: 99, etag: 'raw-etag' })));
    },
    put: () => {
      throw new Error('A public write reached the store');
    },
    delete: () => {
      throw new Error('A public deletion reached the store');
    },
  };
  return { reader: new PublishedContentCapability(raw), raw, documents, calls, failures, homeBlob, cardBlob, orphanBlob, draftBlob };
}

describe('public content capabilities (native manifest)', () => {
  it('hides notes, conversations, secrets and drafts without reading the store', async () => {
    const { reader, calls } = fixture();
    for (const key of ['notes.json', 'conversations/alice/index.json', 'task.json', 'secrets/root.json', 'pages/home/drafts/draft-secret.json', 'unknown.json']) {
      expect((await reader.get(key)).status).toBe(404);
      expect((await reader.conditionalGet(key, 'raw-etag')).status).toBe(404);
    }
    expect(calls).toEqual([]);
    expect(await reader.list('conversations/')).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('projects legacy SSR isolate reads strictly from manifest.json without reading raw meta or exposing drafts', async () => {
    const { reader, calls } = fixture();
    expect(await (await reader.get('config.json')).json()).toEqual({ namespace: 'example' });
    expect(await (await reader.get('icon.json')).json()).toEqual({ tag: 'abc123', type: 'image/png' });
    expect(await (await reader.get('roots.json')).json()).toEqual({ v: 1, pages: {}, prefabs: {} });
    const gen = await reader.conditionalGet('generation.json', null);
    expect(gen.status).toBe(200);
    const genTag = gen.headers.get('etag');
    expect((await reader.conditionalGet('generation.json', genTag)).status).toBe(304);
    expect((await reader.list('pages/published/')).map((one) => one.key)).toEqual(['pages/published/%2F~home~2']);
    expect((await reader.list('pages/gone/')).map((one) => one.key)).toEqual(['pages/gone/%2Fold']);
    expect(await (await reader.get('pages/home/page.json')).json()).toEqual({ live: 2, versions: { 2: 'published' } });
    expect(await (await reader.get('pages/home/versions/2.json')).json()).toEqual({ id: 'home', pattern: '/' });
    expect((await reader.get('pages/home/versions/99.json')).status).toBe(404);
    expect(await (await reader.get('prefabs/card/prefab.json')).json()).toEqual({ live: 1, versions: { 1: 'published' }, type: 'unit' });
    expect(await (await reader.get('prefabs/card/versions/1.json')).json()).toEqual({ root: { id: 'card' } });
    // Raw pages/home/page.json in bucket was never read — projection came strictly from manifest.json.
    expect(calls.some((call) => call.includes('pages/home/page.json'))).toBe(false);
  });

  it('serves manifest.json conditionally in one call and exposes only manifest-referenced blobs and icon', async () => {
    const { reader, calls, homeBlob, cardBlob, orphanBlob, draftBlob } = fixture();
    expect((await reader.conditionalGet(MANIFEST_PATH, 'raw-etag')).status).toBe(304);
    expect(calls).toEqual([`cget ${MANIFEST_PATH}`]);
    expect(await (await reader.get(homeBlob.key)).json()).toEqual({ id: 'home', pattern: '/' });
    expect(await (await reader.get(cardBlob.key)).json()).toEqual({ root: { id: 'card' } });
    expect(await (await reader.get('icons/abc123.json')).json()).toEqual({ type: 'image/png', data: 'ok' });

    calls.length = 0;
    expect((await reader.get(orphanBlob.key)).status).toBe(404);
    expect((await reader.get(draftBlob.key)).status).toBe(404);
    expect((await reader.get('icons/unreferenced.json')).status).toBe(404);
    expect(calls).toEqual([`get ${MANIFEST_PATH}`, `get ${MANIFEST_PATH}`, `get ${MANIFEST_PATH}`]);
  });

  it('lists only manifest-visible keys without scanning the raw bucket', async () => {
    const { reader, calls, homeBlob, cardBlob, orphanBlob } = fixture();
    const keys = (await reader.list('')).map(({ key }) => key);
    expect(keys).toEqual([homeBlob.key, cardBlob.key, 'icons/abc123.json', MANIFEST_PATH].sort());
    expect(keys).not.toContain(orphanBlob.key);
    expect(calls).toEqual([`get ${MANIFEST_PATH}`]);
  });

  it('does not confuse an unavailable manifest with empty content or cache the failure', async () => {
    const { reader, failures, homeBlob } = fixture();
    failures.set(MANIFEST_PATH, 503);
    await expect(reader.get(homeBlob.key)).rejects.toBeInstanceOf(CapabilityError);
    failures.clear();
    expect((await reader.get(homeBlob.key)).status).toBe(200);
  });

  it('does not disclose malformed manifest text in a parser error', async () => {
    const { raw, homeBlob } = fixture();
    const reader = new PublishedContentCapability({ ...raw, get: () => Promise.resolve(new Response('private malformed manifest')) });
    const response = await reader.get(homeBlob.key);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('');
  });

  it('rejects unsafe keys and all writes before using the underlying store', async () => {
    const { reader, calls } = fixture();
    await expect(reader.get('pages/../../notes.json')).rejects.toBeInstanceOf(CapabilityError);
    await expect(reader.list('../')).rejects.toBeInstanceOf(CapabilityError);
    expect(() => reader.put(MANIFEST_PATH, '{}')).toThrow(/read-only/);
    expect(() => reader.delete(MANIFEST_PATH)).toThrow(/read-only/);
    expect(calls).toEqual([]);
  });
});

it('projects a cold sitemap from one manifest with at most eight blob reads in flight', async () => {
  const { reader, raw, documents, calls, homeBlob } = fixture();
  const base = documents['manifest.json'] as Record<string, unknown>;
  const routes = Array.from({ length: 48 }, (_, index) => ({ pattern: '/page-' + index, name: 'page' + index, rev: 1, blob: homeBlob.key }));
  routes.push({ pattern: '/{slug}', name: 'dynamic', rev: 1, blob: homeBlob.key });
  documents['manifest.json'] = { ...base, routes };
  documents[homeBlob.key] = { ssr: true, meta: { date: '2026-01-02' } };
  let active = 0;
  let peak = 0;
  const original = raw.get.bind(raw);
  raw.get = async (key) => {
    if (key !== homeBlob.key) return original(key);
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 1));
    active--;
    return original(key);
  };
  const page = await (await reader.get('sitemap-pages.json')).json() as { pages: { pattern: string; date: string }[] };
  expect(page.pages).toHaveLength(48);
  expect(page.pages[0]).toEqual({ pattern: '/page-0', date: '2026-01-02' });
  expect(calls.filter((call) => call === 'get manifest.json')).toHaveLength(1);
  expect(peak).toBe(8);
});
