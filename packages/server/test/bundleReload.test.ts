import { expect, it } from 'vitest';
import { storesFromSingleOrigin } from '../../router/src/core/core';
import type { IArtifactRef } from '../../router/src/core/core';
import { StoreConnectors } from '../../stores/src/stores';
import { ArtifactStore } from '../src/factory/artifactStore';
import { LineCompositionCache } from '../src/factory/lineComposer';
import { StoreResolver, sriOf } from '../src/factory/shared';
import type { ILocated } from '../src/factory/shared';

const release = '@fixture/tools@1.0.0';
const source = (key: string) => 'export default ' + JSON.stringify(key);

class BundleResolver extends StoreResolver {
  provider = 'primary';

  constructor() {
    super(new StoreConnectors([]), storesFromSingleOrigin('https://code.test'), fetch);
  }

  override locate(ref: IArtifactRef): ILocated {
    const url = new URL(ref.path, 'https://code.test/').href;
    return {
      asset: { providerKey: this.provider, store: 'private-code', key: ref.path, sourceUrl: url },
      url,
      integrity: ref.integrity,
      read: () => Promise.resolve(new Response(source(ref.path))),
    };
  }
}

it('reloads a shared action bundle through a different tile after eviction and still rejects changed grants', async () => {
  const cache = new LineCompositionCache(new ArtifactStore('test', null));
  const resolver = new BundleResolver();
  const tiles: Record<string, IArtifactRef> = {};
  for (const tile of ['content', 'memory', 'service']) {
    tiles[release + '/' + tile + '/server'] = { store: 'provider-private', path: tile, integrity: await sriOf(source(tile)) };
  }

  const reload = async (target: string) => {
    const targetId = release + '/' + target + '/server';
    const ctx = {
      scope: 'test', resolver, epoch: 'one', extraModules: null, extraKey: null, outbound: null, timing: null,
      runtimeId: 'host', iso: { cacheId: 'sa:' + targetId, modules: {} },
      actionBundle: { targetId, release, tiles, trustedSystem: false },
    };
    const plan = await cache.prepare('bundle', ctx);
    if (plan instanceof Response) throw new Error('Expected compiled actions');
    expect(plan.assets).toHaveLength(3);
    const code = await cache.createWorkerCodeFactory('bundle', { ...ctx, ...plan })();
    return { workerName: plan.workerName, modules: code.modules };
  };

  const first = await reload('service');
  expect(await reload('content')).toEqual(first);
  expect(await reload('memory')).toEqual(first);
  resolver.provider = 'another-project';
  await expect(reload('memory')).rejects.toThrow('Materialized source assets changed');
});
