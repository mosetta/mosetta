// The runner's view of a project's roots from the atomic `manifest.json`: missing manifest means
// an empty site; a store that FAILS (5xx, network error, malformed manifest) throws so a failure
// is never kept as the site's truth.
import { describe, expect, it } from 'vitest';
import { blueprintManifestOf, BlueprintManifestUnreadable } from '../../server/src/siteComposition';

const MAIN = '_ns_app_t_component_n_main_v_1';

function source(objects: Record<string, unknown>, failing: readonly string[] = []) {
  return {
    get(key: string): Promise<Response> {
      if (failing.includes(key)) return Promise.resolve(new Response('down', { status: 503 }));
      return Promise.resolve(key in objects ? new Response(JSON.stringify(objects[key])) : new Response('missing', { status: 404 }));
    },
  };
}

describe('the roots of a site', () => {
  it('reads roots directly from manifest.json', async () => {
    const roots = { v: 1, pages: { home: { root: MAIN, refs: [MAIN] } }, prefabs: {} };
    const manifest = {
      version: 1,
      revision: 1,
      generation: 'g1',
      config: {},
      icon: null,
      routes: [],
      gone: [],
      prefabs: {},
      roots,
    };
    expect(await blueprintManifestOf(source({ 'manifest.json': manifest }))).toEqual(roots);
  });

  it('a missing manifest (404) answers an empty site', async () => {
    expect(await blueprintManifestOf(source({}))).toEqual({ v: 1, pages: {}, prefabs: {} });
  });

  it('a store that fails or serves a malformed manifest throws — never an empty site', async () => {
    await expect(blueprintManifestOf(source({}, ['manifest.json']))).rejects.toBeInstanceOf(BlueprintManifestUnreadable);
    await expect(blueprintManifestOf(source({ 'manifest.json': { version: 99 } }))).rejects.toBeInstanceOf(BlueprintManifestUnreadable);
  });
});
