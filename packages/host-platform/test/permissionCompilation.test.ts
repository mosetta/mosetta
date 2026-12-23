import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionCatalogue } from '@mosetta/content/access';
import { ProjectPermissionCatalogues, ProjectPermissionsUnavailable } from '../src/permissions/projectPermissions';

const provider = (base = 'site') => ({
  store: 'public-code' as const, intent: 'read' as const, name: 'catalogue',
  connector: { transport: 'web' as const, url: 'https://' + base + '.test/' },
});

function setup(ttl = 10_000) {
  const state = { now: 10, version: '1.0.0', allow: true, missing: false, fail: false, tag: true };
  const codes: number[] = [];
  const fetcher = vi.fn<typeof fetch>((input, init) => {
    const request = new Request(input, init);
    const version = state.version;
    const etag = '"' + version + '"';
    if (state.fail) return Promise.resolve(new Response(null, { status: 503 }));
    if (request.url.endsWith('/index.json')) {
      if (state.tag && request.headers.get('if-none-match') === etag) return Promise.resolve(new Response(null, { status: 304 }));
      const palettes = { lab: { versions: [version], latest: version } };
      return Promise.resolve(Response.json({ version: 1, palettes }, { headers: state.tag ? { etag } : {} }));
    }
    if (state.missing) return Promise.resolve(new Response(null, { status: 404 }));
    const permission = { name: 'lab.export', title: 'Export', about: 'Export records', target: 'project' };
    return Promise.resolve(Response.json({
      version: 1, pkg: 'lab', release: version,
      entities: [{
        id: 'lab@' + version + '/__palette__/distribution',
        reference: { type: 'distribution', namespace: 'lab', version },
        permissions: state.allow ? [permission] : [],
      }],
    }));
  });
  const book = new ProjectPermissionCatalogues(fetcher, () => state.now, ttl);
  const load = (disabled: string[] = [], base = 'site') => book.snapshot([provider(base)], disabled, true, status => codes.push(status));
  const has = async (disabled?: string[], base?: string) => (await load(disabled, base)).entries.some(e => e.name === 'lab.export');
  return { book, fetcher, state, codes, load, has };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('compilation of revalidated release manifests', () => {
  it('reuses only the definitions, checks each index again and preserves the new observation time', async () => {
    const { load, codes, state, has, fetcher } = setup();
    const compile = vi.spyOn(PermissionCatalogue, 'fromDescriptors');
    const first = await load();
    expect(first.entries.some(e => e.name === 'lab.export')).toBe(true);
    Object.assign(first.entries.at(-1)!, { name: 'changed' });
    state.now += 10_001;
    const second = await load();
    expect(second.checkedAtMs).toBe(state.now);
    expect(second.expiresAtMs).toBe(state.now + 10_000);
    expect(second.entries.at(-1)?.name).toBe('lab.export');
    expect(compile).toHaveBeenCalledOnce();
    expect(codes).toEqual([200, 304]);
    expect(fetcher).toHaveBeenCalledTimes(3);
    state.version = '2.0.0';
    state.allow = false;
    expect(await has()).toBe(false);
    expect(compile).toHaveBeenCalledTimes(2);
    state.fail = true;
    await expect(load()).rejects.toThrow(ProjectPermissionsUnavailable);
    expect(codes).toEqual([200, 304, 200, 503]);
  });

  it('never hides a missing manifest that becomes readable or a changed selection', async () => {
    const { state, has, codes } = setup();
    state.missing = true;
    expect(await has()).toBe(false);
    state.missing = false;
    expect(await has()).toBe(true);
    expect(await has(['lab'])).toBe(false);
    state.allow = false;
    expect(await has([], 'other')).toBe(false);
    expect(await has()).toBe(true);
    expect(codes).toEqual([200, 304, 304, 200, 304]);
  });

  it.each([0, 10_000])('observes uncached content and errors with TTL %i', async ttl => {
    const { state, has, fetcher } = setup(ttl);
    state.tag = false;
    expect(await has()).toBe(true);
    state.allow = false;
    expect(await has()).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(4);
    state.fail = true;
    await expect(has()).rejects.toThrow(ProjectPermissionsUnavailable);
  });

  it('rebuilds when the same release URL is fetched again after immutable cache eviction', async () => {
    const { state, has } = setup();
    expect(await has()).toBe(true);
    // Cycle releases under the same key to evict the original manifest, not the project itself.
    for (let i = 2; i <= 257; i++) {
      state.version = i + '.0.0';
      expect(await has()).toBe(true);
    }
    state.version = '1.0.0';
    state.allow = false;
    expect(await has()).toBe(false);
  });

  it('checks concurrent primary calls independently while sharing only the compiled definitions', async () => {
    const { book, load } = setup();
    await load();
    const compile = vi.spyOn(PermissionCatalogue, 'fromDescriptors');
    const check = vi.fn(() => Promise.resolve(true));
    const snapshots = await Promise.all(Array.from({ length: 8 }, () => book.snapshot([provider()], [], true, undefined, check)));
    expect(check).toHaveBeenCalledTimes(8);
    expect(compile).not.toHaveBeenCalled();
    expect(new Set(snapshots.map(s => s.entries)).size).toBe(8);
  });

  it('does not skip a primary validation or serve stale results after a validator failure', async () => {
    const { book, load, state } = setup();
    const first = await load();
    const check = vi.fn(() => Promise.resolve(true));
    const onIndex = vi.fn();
    const fresh = () => book.snapshot([provider()], [], true, onIndex, check);
    expect((await fresh()).entries).toEqual(first.entries);
    expect(onIndex).toHaveBeenCalledWith(304, true);
    check.mockRejectedValueOnce(new Error('primary down'));
    await expect(fresh()).rejects.toThrow(ProjectPermissionsUnavailable);
    state.fail = true;
    await expect(book.read([provider()])).rejects.toThrow(ProjectPermissionsUnavailable);
    expect(check).toHaveBeenCalledTimes(2);
  });
});
