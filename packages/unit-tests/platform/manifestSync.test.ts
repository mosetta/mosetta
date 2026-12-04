import { expect, it, vi } from 'vitest';
import { EMPTY_SITE_MANIFEST } from '../../content/src/manifest';
import { syncSiteManifest } from '../../host-platform/src/authorities/content/manifestSync';
import type { IStoreCapability } from '../../stores/src/stores';

const older = { ...EMPTY_SITE_MANIFEST, revision: 10, generation: 'older' };
const newer = { ...EMPTY_SITE_MANIFEST, revision: 11, generation: 'newer' };

function storeWith(get: IStoreCapability['get'], put: IStoreCapability['put']): IStoreCapability {
  return { get, put, conditionalGet: vi.fn(), list: vi.fn(), delete: vi.fn() };
}

it('does not use a newer published ETag to overwrite its object with an older SQL snapshot', async () => {
  const built = Promise.withResolvers<void>();
  const releaseHead = Promise.withResolvers<void>();
  let published = older;
  const etagOf = (revision: number) => `"etag-${revision}"`;
  const get = vi.fn(() => Promise.resolve(Response.json(published, { headers: { etag: etagOf(published.revision) } })));
  const put = vi.fn<IStoreCapability['put']>((_key, bytes, meta) => {
    if (meta?.ifMatch !== etagOf(published.revision)) return Promise.resolve(new Response(null, { status: 412 }));
    published = JSON.parse(String(bytes)) as typeof older;
    return Promise.resolve(new Response(null, { headers: { etag: etagOf(published.revision) } }));
  });
  const sync = syncSiteManifest(storeWith(get, put), {
    async readHead() {
      await releaseHead.promise;
      return {
        projectId: 'site', revision: published.revision, generation: published.generation, config: {},
        icon: null, syncedRevision: published.revision, manifestEtag: etagOf(published.revision), updatedAtMs: 0,
      };
    },
    buildManifest() {
      const snapshot = published;
      built.resolve();
      return Promise.resolve(snapshot);
    },
    markManifestSynced: vi.fn(),
  }, 'site');
  await built.promise;
  published = newer;
  releaseHead.resolve();

  await expect(sync).resolves.toEqual(newer);
  expect(get).toHaveBeenCalledOnce();
  expect(put).not.toHaveBeenCalled();
  expect(published).toEqual(newer);
});

it('refuses to write when the existing object needs an update and has no ETag', async () => {
  const put = vi.fn<IStoreCapability['put']>();
  await expect(syncSiteManifest(storeWith(() => Promise.resolve(Response.json(older)), put), {
    readHead: () => Promise.resolve(null),
    buildManifest: () => Promise.resolve(newer),
    markManifestSynced: vi.fn(),
  }, 'site')).rejects.toMatchObject({ status: 503 });
  expect(put).not.toHaveBeenCalled();
});
