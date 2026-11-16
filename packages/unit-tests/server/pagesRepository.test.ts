// The render repository keeps what it read of the live site while the content's generation marker
// stays the same: a request then costs one conditional read. A new marker, a store without one
// (dev) or a minute's age — and everything is read anew.
import { describe, expect, it } from 'vitest';
import { parseStoreConnectors } from '../../stores/src/stores';
import { DOCS_BUDGET_BYTES, PublishedBlueprintCache, PublishedBlueprints } from '../../server/src/PagesRepository';

function store(objects: Record<string, string>) {
  const calls: string[] = [];
  const etagOf = (key: string) => {
    let hash = 0;
    for (const c of objects[key] ?? '') hash = (Math.imul(hash, 31) + c.charCodeAt(0)) >>> 0;
    return `"${hash.toString(16)}"`;
  };
  const stub = {
    get(key: string) {
      calls.push(`get ${key}`);
      return Promise.resolve(key in objects
        ? new Response(objects[key], { status: 200, headers: { etag: etagOf(key) } })
        : new Response('missing', { status: 404 }));
    },
    conditionalGet(key: string, etag: string | null) {
      calls.push(`cget ${key}`);
      if (!(key in objects)) return Promise.resolve(new Response('missing', { status: 404 }));
      if (etag === etagOf(key)) return Promise.resolve(new Response(null, { status: 304, headers: { etag } }));
      return Promise.resolve(new Response(objects[key], { status: 200, headers: { etag: etagOf(key) } }));
    },
    list(prefix: string) {
      calls.push(`list ${prefix}`);
      return Promise.resolve(Object.keys(objects).filter((k) => k.startsWith(prefix)).map((key) => ({ key, size: 0, etag: '' })));
    },
  };
  const providers = parseStoreConnectors([{ name: 'content', store: 'content', intent: 'read', connector: { transport: 'capability', binding: 'CONTENT' } }], { CONTENT: stub });
  return { calls, providers };
}

const site = (): Record<string, string> => ({
  'config.json': JSON.stringify({ languages: ['en', 'ru'], namespace: 'acme' }),
  'pages/published/%2F~home~2': '{}',
  'prefabs/frame/prefab.json': JSON.stringify({ scopeId: 'common', accessVersion: 1, live: 3, versions: { 3: 'published' } }),
  'prefabs/frame/versions/3.json': JSON.stringify({ root: { id: 'f', reference: 'r', children: [] } }),
});

/** what one page request asks of the repository */
async function request(repo: PublishedBlueprints, now: number) {
  await repo.refresh(now);
  await Promise.all([repo.routes(now), repo.languages(now), repo.prefab('frame')]);
}

describe('PublishedBlueprints', () => {
  it('shares cached public values across requests while every uncached read uses its own capability', async () => {
    const cache = new PublishedBlueprintCache();
    const first = store({ ...site(), 'pages/home/versions/2.json': '{"id":"home"}' });
    const before = new PublishedBlueprints({ providers: first.providers, cache });
    before.vouch('same-generation', 0);
    await before.routes(0);
    await before.doc('home', 2);
    const firstReads = first.calls.length;
    const second = store({ ...site(), 'pages/next/versions/1.json': '{"id":"next"}' });
    const current = new PublishedBlueprints({ providers: second.providers, cache });
    expect(current.vouch('same-generation', 1000)).toBe(false);
    expect((await current.routes(1000)).map(({ name }) => name)).toEqual(['home']);
    expect(await current.doc('home', 2)).toEqual({ id: 'home' });
    expect(second.calls).toEqual([]);
    expect(await current.doc('next', 1)).toEqual({ id: 'next' });
    expect(second.calls).toEqual(['get pages/next/versions/1.json']);
    expect(first.calls).toHaveLength(firstReads);
  });

  it('with an unchanged marker, a request costs one conditional read', async () => {
    const { calls, providers } = store({ ...site(), 'generation.json': '{"id":"a"}' });
    const repo = new PublishedBlueprints({ providers });
    await request(repo, 0);
    expect(calls.length, 'the first request reads it all').toBeGreaterThan(3);
    calls.length = 0;
    await request(repo, 1_000);
    expect(calls).toEqual(['cget generation.json']);
  });

  it('a new marker drops what was kept', async () => {
    const objects: Record<string, string> = { ...site(), 'generation.json': '{"id":"a"}' };
    const { calls, providers } = store(objects);
    const repo = new PublishedBlueprints({ providers });
    await request(repo, 0);
    objects['pages/published/%2Fabout~about~1'] = '{}';
    objects['generation.json'] = '{"id":"b"}';
    calls.length = 0;
    await request(repo, 1_000);
    expect(calls).toContain('list pages/published/');
    expect((await repo.routes(1_000)).map((r) => r.name).sort()).toEqual(['about', 'home']);
  });

  it('without a marker (dev) every request reads anew', async () => {
    const { calls, providers } = store(site());
    const repo = new PublishedBlueprints({ providers });
    await request(repo, 0);
    calls.length = 0;
    await request(repo, 1_000);
    expect(calls).toEqual(expect.arrayContaining(['list pages/published/', 'get config.json', 'get prefabs/frame/prefab.json']));
  });

  it('a generation the caller vouches for is never asked: the same one keeps everything, another drops all but the documents', async () => {
    const objects: Record<string, string> = { ...site(), 'pages/home/versions/2.json': JSON.stringify({ id: 'home' }) };
    const { calls, providers } = store(objects);
    const repo = new PublishedBlueprints({ providers });
    const vouched = async (tag: string, now: number) => {
      const dropped = repo.vouch(tag, now);
      await Promise.all([repo.routes(now), repo.languages(now), repo.prefab('frame'), repo.doc('home', 2)]);
      return dropped;
    };
    expect(await vouched('"g1"', 0), 'a first generation').toBe(true);
    calls.length = 0;
    expect(await vouched('"g1"', 120_000), 'the same one, minutes later').toBe(false);
    expect(calls, 'nothing asked, not even the marker').toEqual([]);
    objects['pages/published/%2Fabout~about~1'] = '{}';
    expect(await vouched('"g2"', 121_000)).toBe(true);
    expect(calls).toEqual(expect.arrayContaining(['list pages/published/', 'get config.json', 'get prefabs/frame/prefab.json']));
    expect(calls, 'a revision document never changes: kept').not.toContain('get pages/home/versions/2.json');
    expect(calls.some((c) => c.includes('generation.json')), 'the marker is the caller\'s to read').toBe(false);
    expect((await repo.routes(121_000)).map((r) => r.name).sort()).toEqual(['about', 'home']);
  });

  it('keeps revision documents within a byte budget, least recently used out; a list keeps metas only', async () => {
    // documents of ~1/5 of the budget each: six read, the oldest is forgotten
    const big = (n: number) => JSON.stringify({ id: `p${n}`, meta: { title: `page ${n}` }, children: [], pad: 'x'.repeat(Math.floor(DOCS_BUDGET_BYTES / 5)) });
    const objects: Record<string, string> = {};
    for (let n = 1; n <= 6; n++) objects[`pages/p${n}/versions/1.json`] = big(n);
    objects['pages/huge/versions/1.json'] = JSON.stringify({ id: 'huge', pad: 'x'.repeat(DOCS_BUDGET_BYTES) });
    const { calls, providers } = store(objects);
    const repo = new PublishedBlueprints({ providers });
    for (let n = 1; n <= 6; n++) await repo.doc(`p${n}`, 1);
    calls.length = 0;
    await repo.doc('p6', 1);
    expect(calls, 'the newest is kept').toEqual([]);
    await repo.doc('p1', 1);
    expect(calls, 'the oldest was let go').toEqual(['get pages/p1/versions/1.json']);
    calls.length = 0;
    await repo.doc('huge', 1);
    await repo.doc('huge', 1);
    expect(calls, 'a document over half the budget is read anew, never kept').toEqual(['get pages/huge/versions/1.json', 'get pages/huge/versions/1.json']);
    expect(repo.sizeOf('huge', 1)).toBeGreaterThan(DOCS_BUDGET_BYTES);

    const listCalls = store(objects);
    const viaList = new PublishedBlueprints({ providers: listCalls.providers });
    expect((await viaList.meta('p2', 1))?.title).toBe('page 2');
    listCalls.calls.length = 0;
    expect((await viaList.meta('p2', 1))?.title, 'the meta is kept').toBe('page 2');
    await viaList.doc('p2', 1);
    expect(listCalls.calls, 'but not the document it came from').toEqual(['get pages/p2/versions/1.json']);
  });

  it('a read started before a new generation does not land after it; a vouched generation is kept ten minutes at most', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r; 
    });
    const objects: Record<string, string> = { ...site() };
    const { calls, providers } = store(objects);
    const repo = new PublishedBlueprints({ providers });
    repo.vouch('"g1"', 0);
    // hold the first listing until the generation has moved on
    const original = (repo as unknown as { manager: { pick: (s: string, op: string) => { list: (p: string) => Promise<unknown> } } }).manager;
    const pick = original.pick.bind(original);
    (original as unknown as { pick: unknown }).pick = (storeName: string, op: string) => {
      const handle = pick(storeName, op);
      if (op !== 'list') return handle;
      // the listing as the store had it WHEN ASKED, delivered only after the generation moved on
      return { ...handle, list: async (prefix: string) => {
        const early = await handle.list(prefix); await gate; return early; 
      } };
    };
    const stale = repo.routes(1);
    objects['pages/published/%2Fabout~about~1'] = '{}';
    repo.vouch('"g2"', 2);
    (original as unknown as { pick: unknown }).pick = pick;
    const fresh = await repo.routes(3);
    release();
    await stale;
    expect(fresh.map((r) => r.name).sort()).toEqual(['about', 'home']);
    expect((await repo.routes(4)).map((r) => r.name).sort(), 'the late g1 listing did not overwrite g2').toEqual(['about', 'home']);
    calls.length = 0;
    expect(repo.vouch('"g2"', 300_000), 'the same generation, five minutes on').toBe(false);
    expect(repo.vouch('"g2"', 700_000), 'ten minutes on — read anew, a store edited by hand is seen').toBe(true);
  });

  it('keeps nothing longer than a minute on the marker\'s word', async () => {
    const { calls, providers } = store({ ...site(), 'generation.json': '{"id":"a"}' });
    const repo = new PublishedBlueprints({ providers });
    await request(repo, 0);
    calls.length = 0;
    await request(repo, 61_000);
    expect(calls).toContain('list pages/published/');
  });
});
