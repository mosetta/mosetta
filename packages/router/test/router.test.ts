import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { AppError } from '@mosetta/core';
import {
  CATALOG_MODULE,
  CATALOG_MODULE_ENV,
  COMPOSED_ENV,
  CONTENT_GENERATION_HEADER,
  DEGRADED_HEADER,
  ISOLATE_ENTRY_MODULE,
  RECOMPOSED_HEADER,
  RECOMPOSE_HEADER,
  RECOMPOSE_MANIFEST_ENTRY,
  RECOMPOSE_REFS_HEADER,
  RouterError,
  SITE_ENGINE_ENV,
  SITE_ENGINE_HEADER,
  storesFromSingleOrigin,
  UNIVERSAL_GLUE_SOURCE,
} from '../src/core/core';

function instantiateGlue(moduleFetch: (request: Request, env: Record<string, unknown>, ctx: unknown) => Promise<Response>) {
  const transformed = UNIVERSAL_GLUE_SOURCE
    .replace('import module from \'./module.js\';', '')
    .replace('export default ', 'const exported = ') + '\nexported;';
  return vm.runInNewContext(transformed, { module: { fetch: moduleFetch }, Response }) as {
    fetch: (request: Request, env: Record<string, unknown>, ctx?: unknown) => Promise<Response>;
  };
}

describe('storesFromSingleOrigin', () => {
  it('returns empty stores for an empty origin', () => {
    expect(storesFromSingleOrigin('')).toEqual({
      providers: [],
      content: { publicBase: '', privateBase: '' },
    });
  });

  it('derives the four store bases and normalizes a missing trailing slash', () => {
    const withoutSlash = storesFromSingleOrigin('http://127.0.0.1:3000');
    const withSlash = storesFromSingleOrigin('http://127.0.0.1:3000/');
    const expected = {
      providers: [{ publicBase: 'http://127.0.0.1:3000/', privateBase: 'http://127.0.0.1:3000/private/' }],
      content: { publicBase: 'http://127.0.0.1:3000/__mosetta__/', privateBase: 'http://127.0.0.1:3000/__mosetta__/content/' },
    };
    expect(withoutSlash).toEqual(expected);
    expect(withSlash).toEqual(expected);
  });
});

describe('UNIVERSAL_GLUE_SOURCE', () => {
  it('merges per-request bindings over static env and forwards to module.fetch', async () => {
    const glue = instantiateGlue((_req, env) => Promise.resolve(Response.json(env)));
    const response = await glue.fetch(
      new Request('https://site.test/'),
      { STATIC: 'a', OVERRIDE: 'old' },
      { props: { bindings: { OVERRIDE: 'new', REQUEST_ONLY: 'b' } } },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ STATIC: 'a', OVERRIDE: 'new', REQUEST_ONLY: 'b' });
  });

  it('returns 500 ISOLATE_FAILED JSON when per-request bindings are missing or invalid', async () => {
    const glue = instantiateGlue(() => Promise.resolve(new Response('ok')));
    for (const ctx of [undefined, {}, { props: {} }, { props: { bindings: null } }, { props: { bindings: [] } }]) {
      const response = await glue.fetch(new Request('https://site.test/'), {}, ctx);
      expect(response.status).toBe(500);
      expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
      expect(await response.json()).toEqual({
        error: { code: 'ISOLATE_FAILED', message: 'The host did not supply per-request bindings' },
      });
    }
  });

  it('converts uncaught module errors into 500 ISOLATE_FAILED JSON', async () => {
    const glue = instantiateGlue(() => Promise.reject(new Error('boom')));
    const response = await glue.fetch(new Request('https://site.test/'), {}, { props: { bindings: {} } });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: { code: 'ISOLATE_FAILED', message: 'boom' },
    });
  });
});

describe('RouterError and protocol constants', () => {
  it('RouterError extends AppError with ROUTER_ERROR default tag and optional metadata', () => {
    const cause = new Error('network');
    const error = new RouterError('isolate crashed', { status: 502, exposure: 'public', parentError: cause });
    expect(error).toBeInstanceOf(AppError);
    expect(AppError.isAppError<RouterError>(error, 'ROUTER_ERROR')).toBe(true);
    expect(error.status).toBe(502);
    expect(error.exposure).toBe('public');
    expect(error.parentError).toBe(cause);
    expect(error.message).toBe('isolate crashed');
  });

  it('exports stable isolate protocol names and headers', () => {
    expect(ISOLATE_ENTRY_MODULE).toBe('module.js');
    expect(CATALOG_MODULE).toBe('catalog.js');
    expect(CATALOG_MODULE_ENV).toBe('CATALOG_MODULE');
    expect(COMPOSED_ENV).toBe('COMPOSED');
    expect(SITE_ENGINE_ENV).toBe('SITE_ENGINE');
    expect(DEGRADED_HEADER).toBe('x-mosetta-degraded');
    expect(RECOMPOSE_HEADER).toBe('x-mosetta-recompose');
    expect(RECOMPOSE_MANIFEST_ENTRY).toBe('recompose.json');
    expect(RECOMPOSED_HEADER).toBe('x-mosetta-recomposed');
    expect(RECOMPOSE_REFS_HEADER).toBe('x-mosetta-recompose-refs');
    expect(SITE_ENGINE_HEADER).toBe('x-mosetta-site-engine');
    expect(CONTENT_GENERATION_HEADER).toBe('x-mosetta-content-generation');
  });
});
