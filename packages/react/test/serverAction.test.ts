import { describe, expect, it } from 'vitest';
import { AppError } from '@mosetta/core';
import { DefaultPageManager } from '@mosetta/runtime/client';
import {
  buildActionQueryKey,
  createServerStubHandle,
  mergeActionTags,
  resolveBlockOrigin,
} from '../src/hooks/serverActionSupport';
import { ReactBindingError, ServerActionCallError } from '../src/errors';

describe('serverAction support helpers', () => {
  it('merges and deduplicates cache/invalidation tags', () => {
    expect(mergeActionTags(undefined, undefined)).toEqual([]);
    expect(mergeActionTags(['a', 'b'], undefined)).toEqual(['a', 'b']);
    expect(mergeActionTags(undefined, ['b'])).toEqual(['b']);
    expect(mergeActionTags(['a', 'b'], ['b', 'c'])).toEqual(['a', 'b', 'c']);
  });

  it('builds deterministic query keys with optional block origin', () => {
    const plain = buildActionQueryKey({
      fullId: '_ns_shop_t_server_n_cart_v_1',
      actionName: 'get',
      input: { b: 2, a: 1 },
      origin: null,
    });
    const reordered = buildActionQueryKey({
      fullId: '_ns_shop_t_server_n_cart_v_1',
      actionName: 'get',
      input: { a: 1, b: 2 },
      origin: null,
    });
    expect(plain).toBe(reordered);

    const withOrigin = buildActionQueryKey({
      fullId: '_ns_shop_t_server_n_cart_v_1',
      actionName: 'get',
      input: { a: 1 },
      origin: 'page:home#n1',
    });
    expect(withOrigin.endsWith('@page:home#n1')).toBe(true);
  });

  it('resolves block origin from the active page manager and node id', () => {
    const pages = new DefaultPageManager({
      id: 'home',
      reference: '_ns_app_t_component_n_main_v_1',
      pattern: '/',
      origin: 'pages/home',
      children: [],
    } as never);
    expect(resolveBlockOrigin(pages, 'hero')).toBe('pages/home&node=hero');
    expect(resolveBlockOrigin(null, 'hero')).toBeNull();
    expect(resolveBlockOrigin(pages, undefined)).toBeNull();
  });

  it('creates per-hook SSR stub handles: query is loading, manual throws ReactBindingError on start', () => {
    const queryHandle = createServerStubHandle<Record<string, unknown>, string>(false);
    expect(queryHandle.snapshot().isLoading()).toBe(true);
    expect(queryHandle.subscribe(() => {})).toBeTypeOf('function');

    const manualHandle = createServerStubHandle<{ x: number }, string>(true);
    const snap = manualHandle.snapshot();
    expect(snap.isIdle()).toBe(true);

    let caught: unknown;
    try {
      snap.start?.({ x: 1 });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ReactBindingError);
    expect(AppError.isAppError(caught, 'REACT_SERVER_ACTION_MANUAL_SSR')).toBe(true);
  });

  it('re-exports ServerActionCallError from serverAction entry', async () => {
    const entry = await import('../src/serverAction');
    expect(entry.ServerActionCallError).toBe(ServerActionCallError);
  });
});
