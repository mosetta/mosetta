// The runner's view of a project's roots: the file every publish keeps — or, where it names no
// page (a store from before it, a file a failed write left), what the live site says. A store that
// FAILS is not "nothing published": it is an error the runner must not keep as the site's truth.
import { describe, expect, it } from 'vitest';
import { blueprintManifestOf, BlueprintManifestUnreadable } from '../../server/src/siteComposition';

const MAIN = '_ns_app_t_component_n_main_v_1';
const doc = { reference: MAIN, ssr: true, children: [] };

function source(objects: Record<string, unknown>, failing: readonly string[] = []) {
  return {
    get(key: string): Promise<Response> {
      if (failing.includes(key)) return Promise.resolve(new Response('down', { status: 503 }));
      return Promise.resolve(key in objects ? new Response(JSON.stringify(objects[key])) : new Response('missing', { status: 404 }));
    },
    list(prefix: string): Promise<{ key: string }[]> {
      if (failing.includes(`list ${prefix}`)) return Promise.reject(new Error('the store is down'));
      return Promise.resolve(Object.keys(objects).filter((k) => k.startsWith(prefix)).map((key) => ({ key })));
    },
  };
}

describe('the roots of a site', () => {
  it('the file, when it names pages', async () => {
    const file = { v: 1, pages: { home: { root: MAIN, refs: [MAIN] } }, prefabs: {} };
    expect(await blueprintManifestOf(source({ 'roots.json': file }))).toEqual(file);
  });

  it('no file, or one that names no page: read from the live site', async () => {
    const live = { 'pages/published/%2F~home~2': {}, 'pages/home/versions/2.json': doc };
    for (const stored of [{}, { 'roots.json': { v: 1, pages: {}, prefabs: { frame: { refs: [] } } } }]) {
      const roots = await blueprintManifestOf(source({ ...stored, ...live }));
      expect(Object.keys(roots.pages)).toEqual(['home']);
    }
  });

  it('a store that fails throws — never an empty site', async () => {
    await expect(blueprintManifestOf(source({}, ['roots.json']))).rejects.toBeInstanceOf(BlueprintManifestUnreadable);
    await expect(blueprintManifestOf(source({}, ['list pages/published/']))).rejects.toBeInstanceOf(BlueprintManifestUnreadable);
    const live = { 'pages/published/%2F~home~2': {} };
    await expect(blueprintManifestOf(source(live, ['pages/home/versions/2.json']))).rejects.toBeInstanceOf(BlueprintManifestUnreadable);
  });
});
