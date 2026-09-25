import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import { DI_CONTAINER_TOKEN } from '@distrojs/di';
import {
  findRefProvider,
  isRefValue,
  MODULES_HOLDER_TOKEN,
  PAGE_MANAGER_TOKEN,
  parseRef,
  REF_VIEWS_TOKEN,
  resolveRefs,
} from '@distrojs/runtime/client';
import type { IModulesHolder, IRefProviderDeclaration, IRefTreeNode, IRefValue } from '@distrojs/runtime/client';
import type { IRouteMatch } from '@distrojs/core';
import { useDi } from './di';

const NO_VIEWS: Readonly<Record<string, unknown>> = Object.freeze({});
const NO_SUBSCRIPTION = () => () => {};

/** what a loaded component module declares it provides; nothing for a module not loaded (yet) */
export function declarationOf(holder: IModulesHolder | null, reference: string): IRefProviderDeclaration | null {
  if (!holder) return null;
  try {
    const loaded = holder.getModule(reference) as { module?: { provides?: IRefProviderDeclaration } } | undefined;
    return loaded?.module?.provides ?? null;
  } catch {
    return null;
  }
}

/** one reference read against the tree: the provider found lexically, its adapter asked */
export function readRef(
  page: IRefTreeNode,
  consumerId: string,
  ref: IRefValue,
  holder: IModulesHolder | null,
  views: Readonly<Record<string, unknown>>,
  route: IRouteMatch | null,
): unknown {
  const parsed = parseRef(ref.$ref);
  if (!parsed) return undefined;
  const found = findRefProvider(page, consumerId, parsed.name, (reference) => declarationOf(holder, reference));
  if (!found) return undefined;
  try {
    return found.provides.refs.read(found.node.settings ?? {}, parsed.key, { view: views[parsed.name] ?? null, route });
  } catch {
    return undefined; // a provider's bug must not take the consumer down with it
  }
}

interface IResolved {
  readonly raw: Record<string, unknown>;
  readonly page: unknown;
  readonly views: unknown;
  readonly values: readonly unknown[];
  readonly result: Record<string, unknown>;
}

/**
 * A node's settings with every reference replaced by the value its provider hands out.
 * SUBSCRIBED to the page and to the editor's views: the provider is another node, and editing
 * it (a translation typed in the editor) must reach this consumer, whose own node did not
 * change. Settings without references come back untouched, with no subscription at all.
 */
export function useResolvedSettings(nodeId: string, raw: Record<string, unknown>): Record<string, unknown> {
  const di = useDi(DI_CONTAINER_TOKEN);
  const hasRefs = useMemo(() => Object.values(raw).some(isRefValue), [raw]);
  const manager = di.hasByToken(PAGE_MANAGER_TOKEN) ? di.getByToken(PAGE_MANAGER_TOKEN) : null;
  const views = di.hasByToken(REF_VIEWS_TOKEN) ? di.getByToken(REF_VIEWS_TOKEN) : null;
  const holder = di.hasByToken(MODULES_HOLDER_TOKEN) ? di.getByToken(MODULES_HOLDER_TOKEN) : null;
  const cache = useRef<IResolved | null>(null);

  const subscribe = useCallback((listener: () => void) => {
    const offPage = manager?.subscribe(listener);
    const offViews = views?.subscribe(listener);
    return () => {
      offPage?.();
      offViews?.();
    };
  }, [manager, views]);

  const snapshot = useCallback((): Record<string, unknown> => {
    if (!hasRefs || !manager) return raw;
    const page = manager.getCurrentPage();
    const viewSnapshot = views?.snapshot() ?? NO_VIEWS;
    const last = cache.current;
    if (last && last.raw === raw && last.page === page && last.views === viewSnapshot) return last.result;
    const route = (page as { route?: IRouteMatch }).route ?? null;
    const values: unknown[] = [];
    const result = resolveRefs(raw, (ref) => {
      const value = readRef(page, nodeId, ref, holder, viewSnapshot, route);
      values.push(value);
      return value;
    });
    // an unrelated edit elsewhere on the page must not hand this consumer a new object
    if (last && last.raw === raw && last.values.length === values.length && last.values.every((v, i) => Object.is(v, values[i]))) {
      cache.current = { ...last, page, views: viewSnapshot };
      return last.result;
    }
    cache.current = { raw, page, views: viewSnapshot, values, result };
    return result;
  }, [hasRefs, manager, views, holder, raw, nodeId]);

  return useSyncExternalStore(hasRefs ? subscribe : NO_SUBSCRIPTION, snapshot, snapshot);
}
