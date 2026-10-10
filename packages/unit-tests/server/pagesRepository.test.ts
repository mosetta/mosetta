// The render repository keeps what it read of the live site while the content's generation marker
// stays the same: a request then costs one conditional read. A new marker, a store without one
// (dev) or a minute's age — and everything is read anew.
import { describe, expect, it } from 'vitest';
import { parseProviders } from '../../provider/src/provider';
import { PublishedPagesRepository } from '../../server/src/PagesRepository';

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
  const providers = parseProviders([{ name: 'content', store: 'content', intent: 'read', connector: { transport: 'capability', binding: 'CONTENT' } }], { CONTENT: stub });
  return { calls, providers };
}

const site = (): Record<string, string> => ({
  'config.json': JSON.stringify({ languages: ['en', 'ru'], namespace: 'acme' }),
  'pages/published/%2F~home~2': '{}',
  'prefabs/frame/prefab.json': JSON.stringify({ live: 3, versions: { 3: 'published' } }),
  'prefabs/frame/versions/3.json': JSON.stringify({ root: { id: 'f', reference: 'r', children: [] } }),
});

/** what one page request asks of the repository */
async function request(repo: PublishedPagesRepository, now: number) {
  await repo.refresh(now);
  await Promise.all([repo.routes(now), repo.languages(now), repo.prefab('frame')]);
}

describe('PublishedPagesRepository', () => {
  it('with an unchanged marker, a request costs one conditional read', async () => {
    const { calls, providers } = store({ ...site(), 'generation.json': '{"id":"a"}' });
    const repo = new PublishedPagesRepository({ providers });
    await request(repo, 0);
    expect(calls.length, 'the first request reads it all').toBeGreaterThan(3);
    calls.length = 0;
    await request(repo, 1_000);
    expect(calls).toEqual(['cget generation.json']);
  });

  it('a new marker drops what was kept', async () => {
    const objects: Record<string, string> = { ...site(), 'generation.json': '{"id":"a"}' };
    const { calls, providers } = store(objects);
    const repo = new PublishedPagesRepository({ providers });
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
    const repo = new PublishedPagesRepository({ providers });
    await request(repo, 0);
    calls.length = 0;
    await request(repo, 1_000);
    expect(calls).toEqual(expect.arrayContaining(['list pages/published/', 'get config.json', 'get prefabs/frame/prefab.json']));
  });

  it('a generation the caller vouches for is never asked: the same one keeps everything, another drops all but the documents', async () => {
    const objects: Record<string, string> = { ...site(), 'pages/home/versions/2.json': JSON.stringify({ id: 'home' }) };
    const { calls, providers } = store(objects);
    const repo = new PublishedPagesRepository({ providers });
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

  it('keeps nothing longer than a minute on the marker\'s word', async () => {
    const { calls, providers } = store({ ...site(), 'generation.json': '{"id":"a"}' });
    const repo = new PublishedPagesRepository({ providers });
    await request(repo, 0);
    calls.length = 0;
    await request(repo, 61_000);
    expect(calls).toContain('list pages/published/');
  });
});
