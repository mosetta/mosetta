import { describe, expect, it, vi } from 'vitest';
import type { IWorkerCode, IWorkerStub } from '@mosetta/server/types';
import { wrapLoaderWithLocalOutbound } from '../src/devServerHostContext';
import { NodeWorkerLoader } from '../src/isolateLoader';
import { resolveIntersectionLimits } from '../src/limits';

const origin = 'https://app.test';

function code(url: string): IWorkerCode {
  return {
    mainModule: 'worker.js',
    modules: {
      'worker.js': `
        async function read() {
          try {
            return await (await fetch(${JSON.stringify(url)})).text();
          } catch (error) {
            if (!error.message.includes('not permitted')) throw error;
            return 'denied';
          }
        }
        const startup = await read();
        export default {
          async fetch() { return Response.json([startup, await read()]); }
        };
      `,
    },
  };
}

async function invoke(stub: IWorkerStub) {
  const response = await stub.getEntrypoint().fetch(new Request(origin));
  return response.json();
}

describe('dev worker globalOutbound', () => {
  it('denies explicit null at startup and on warm calls even with SSRF checks disabled', async () => {
    const loader = new NodeWorkerLoader({ limits: { enforceSsrf: false } });
    try {
      const source = code('data:text/plain,default');
      const blocked = loader.get('blocked', () => ({ ...source, globalOutbound: null }));
      expect(await invoke(blocked)).toEqual(['denied', 'denied']);
      expect(await invoke(blocked)).toEqual(['denied', 'denied']);
      expect(await invoke(loader.load(source))).toEqual(['default', 'default']);
    } finally {
      await loader.dispose();
    }
  });

  it('only supplies the local fetcher when outbound is omitted, for both get and load', async () => {
    const loader = new NodeWorkerLoader();
    const localFetch = vi.fn(() => Promise.resolve(new Response('local')));
    const publicFetch = vi.fn(() => Promise.resolve(new Response('public')));
    const onLimitViolation = vi.fn();
    const wrapped = wrapLoaderWithLocalOutbound(loader, {
      localOrigins: new Set([origin]),
      publicFetch,
      onLimitViolation,
      resolvedLimits: resolveIntersectionLimits(),
      getState: () => ({ worker: null, registry: null, localFetch }),
    });
    try {
      const source = code(origin + '/file');
      const blocked = { ...source, globalOutbound: null };
      expect(await invoke(wrapped.get('blocked', () => blocked))).toEqual(['denied', 'denied']);
      expect(await invoke(wrapped.load!(blocked))).toEqual(['denied', 'denied']);
      expect(localFetch).not.toHaveBeenCalled();
      expect(await invoke(wrapped.get('local', () => source))).toEqual(['local', 'local']);
      expect(await invoke(wrapped.load!(source))).toEqual(['local', 'local']);
      const custom = { fetch: () => Promise.resolve(new Response('custom')) };
      expect(await invoke(wrapped.load!({ ...source, globalOutbound: custom }))).toEqual(['custom', 'custom']);
      expect(localFetch).toHaveBeenCalledTimes(4);
      expect(publicFetch).not.toHaveBeenCalled();
      await expect(invoke(wrapped.load!(code('http://127.0.0.1/')))).rejects.toThrow(/Blocked internal/);
      expect(onLimitViolation).toHaveBeenCalledOnce();
      expect(publicFetch).not.toHaveBeenCalled();
      expect(await invoke(wrapped.load!(code('https://outside.test/')))).toEqual(['public', 'public']);
      expect(publicFetch).toHaveBeenCalledTimes(2);
    } finally {
      await loader.dispose();
    }
  });
});
