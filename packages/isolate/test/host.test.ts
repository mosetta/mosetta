import { describe, expect, it } from 'vitest';
import { IsolatePool } from '../src/pool.mjs';
import { WorkerdLoader } from '../src/loader.mjs';

const settings = { binary: '/missing-isolate-executable', sha256: '0'.repeat(64) };

describe('isolate host without native dependencies', () => {
  it('rejects invalid limits before attempting startup', async () => {
    for (const options of [{ cpuMs: 0 }, { processes: 129 }, { timeoutMs: 1 }, { maxActive: 0 }, { memoryMb: 0 }]) {
      expect(() => new IsolatePool({ ...settings, ...options })).toThrow(RangeError);
    }
    const pool = new IsolatePool(settings);
    await expect(pool.create({ source: '' })).rejects.toThrow('module source');
    await expect(pool.create({ source: 'export const x = 1', limits: { memoryMb: -1 } })).rejects.toThrow(RangeError);
    expect(pool.snapshot().starts).toBe(0);
    await pool.dispose();
    await expect(pool.create({ source: 'export const x = 1' })).rejects.toThrow('disposed');
  });

  it('cleans up after failed verification and refuses to reuse a disposed loader', async () => {
    const loader = new WorkerdLoader(settings);
    loader.setPublicFetch(() => Promise.resolve(new Response(null)));
    expect(() => loader.setPublicFetch(() => Promise.resolve(new Response(null)))).toThrow('already in use');
    expect(loader.warmIsolateKeys()).toEqual([]);
    await expect(loader.ready()).rejects.toThrow('ENOENT');
    await Promise.all([loader.dispose(), loader.dispose()]);
    expect(loader.snapshot()).toMatchObject({ active: 0, grants: 0, warm: 0, workers: [] });
    await expect(loader.ready()).rejects.toThrow('disposed');
  });

  it('honors pre-abort and does not run the code factory', async () => {
    const loader = new WorkerdLoader(settings);
    const worker = loader.get('cancel', () => {
      throw new Error('unexpected factory invocation');
    });
    const signal = AbortSignal.abort();
    await expect(worker.getEntrypoint().fetch(new Request('https://test.invalid/', { signal })))
      .rejects.toBe(signal.reason);
    expect(loader.snapshot().workers).toHaveLength(0);
    await loader.dispose();
  });
});

describe('explicit capability policies', () => {
  it('snapshots method references, allows narrower grants and rejects copied tokens', async () => {
    const { capability, bindingsFor, methodsFor } = await import('../src/capability.mjs');
    const methods = { lookup: () => 'original', mutate: () => 'write' };
    const grant = capability(methods);
    methods.lookup = () => 'replaced';
    expect(methodsFor(grant, null).get('lookup')()).toBe('original');
    expect(methodsFor(grant, ['lookup']).has('mutate')).toBe(false);
    expect(() => methodsFor(grant, ['unlisted'])).toThrow('permitted');
    expect(methodsFor(structuredClone(grant), null)).toBeNull();
    expect(methodsFor(methods, ['lookup']).get('lookup')()).toBe('replaced');
    expect(methodsFor(methods, ['missing'])).toBeNull();
    expect(bindingsFor({ grant }).grant).toBe(grant);
    expect(methodsFor(bindingsFor({ methods }).methods, null).get('mutate')()).toBe('write');
    expect(() => bindingsFor([])).toThrow(TypeError);
    expect(() => bindingsFor({ ['__proto__']: grant })).toThrow(TypeError);
    expect(() => capability({})).toThrow(TypeError);
    expect(() => capability({ then: () => null })).toThrow(TypeError);
    const accessor = Object.defineProperty({}, 'value', {
      get() {
        throw new Error('unexpected getter');
      },
    });
    expect(() => capability(accessor)).toThrow(TypeError);
  });

  it('keeps compatibility names opt-in and rejects conflicting policies', async () => {
    const { legacyBindingMethods } = await import('../src/legacy.mjs');
    expect(legacyBindingMethods(() => 'Secrets')('id')).toEqual(['get']);
    expect(legacyBindingMethods(() => null)('id')).toBeNull();
    expect(() => legacyBindingMethods(() => 'unknown')('id')).toThrow('Unknown');
    expect(() => new WorkerdLoader({
      ...settings, bindingType: () => 'Store', bindingMethods: () => ['get'],
    })).toThrow('single binding policy');
    expect(() => new WorkerdLoader({ ...settings, flushBindings: [''] })).toThrow('notification');
  });
});
