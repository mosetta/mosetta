import { describe, expect, it, vi } from 'vitest';
import { completeSharedDescriptors } from '../../server/src/factory/sharedDescriptors';
import { mosaicTileSlice, tileDescriptorsOf } from '../../server/src/scriptEntries';

const root = 'example@1.0.0/workshop/component';
const sdk = 'deps/@example/sdk@1.0.0';
const units = sdk + '/units';
const tile = 'other@1.0.0/secret/component';
const descriptor = (id: string, dependencies: string[] = []) => ({ id, dependencies, integrity: 'sha256-fixture' });

describe('shared dependencies after a palette leaves the platform release', () => {
  it('fills only exact reachable public dependencies with a single primary index read', async () => {
    const newer = descriptor('deps/@example/sdk@2.0.0');
    const page = { ...descriptor(root, [sdk, tile]), provider: 'project' };
    const entries = {
      [sdk]: { ...descriptor(sdk), lazyDependencies: [units] },
      [units]: descriptor(units, [sdk]),
      [newer.id]: descriptor(newer.id),
      [tile]: descriptor(tile),
      'deps/unused@1.0.0': descriptor('deps/unused@1.0.0'),
    };
    const read = vi.fn(() => Promise.resolve(Response.json({ version: 1, entries })));
    const full = await completeSharedDescriptors([page, newer], read);
    expect(read).toHaveBeenCalledExactlyOnceWith('deps/index.json');
    expect(full).toEqual([page, newer, entries[sdk], entries[units]]);
    expect(Object.keys(mosaicTileSlice({ reference: root }, tileDescriptorsOf(full)))).toEqual([root, sdk, units]);
  });

  it('skips complete manifests and refuses unrelated or unverified entries', async () => {
    const read = vi.fn(() => Promise.resolve(Response.json({ version: 1, entries: {
      [sdk]: descriptor(units), [units]: { id: units }, 'deps/x@1.0.0': { ...descriptor('deps/x@1.0.0'), provider: 'other' },
    } })));
    const complete = [descriptor(root, [sdk]), descriptor(sdk)];
    expect(await completeSharedDescriptors(complete, read)).toBe(complete);
    expect(read).not.toHaveBeenCalled();
    const partial = [descriptor(root, [sdk, units, 'deps/x@1.0.0'])];
    expect(await completeSharedDescriptors(partial, read)).toBe(partial);
    expect(await completeSharedDescriptors(partial, () => Promise.resolve(new Response(null, { status: 404 })))).toBe(partial);
    expect(await completeSharedDescriptors(partial, () => Promise.reject(new Error('offline')))).toBe(partial);
  });
});
