import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import {
  isRefValue,
  TILES_HOLDER_TOKEN,
  PAGE_MANAGER_TOKEN,
  parseRef,
  REF_VIEWS_TOKEN,
  RefTreeResolver,
  resolveRefs,
} from '@mosetta/runtime/client';
import type { ITilesHolder, IRefProviderDeclaration, IRefTreeNode, IRefValue } from '@mosetta/runtime/client';
import type { IRouteMatch } from '@mosetta/core';
import { useDi } from './di';

const NO_VIEWS: Readonly<Record<string, unknown>> = Object.freeze({});
const NO_SUBSCRIPTION = () => () => {};

export interface IReadRefOptions {
  readonly page: IRefTreeNode;
  readonly consumerId: string;
  readonly ref: IRefValue;
  readonly holder: ITilesHolder | null;
  readonly views: Readonly<Record<string, unknown>>;
  readonly route: IRouteMatch | null;
}

/**
 * Resolves reference values against the blueprint tree's lexical providers.
 */
export class RefValueReader {
  /** What a loaded component module declares it provides; null when not loaded yet. */
  static declarationOf(holder: ITilesHolder | null, reference: string): IRefProviderDeclaration | null {
    if (!holder) return null;
    try {
      const loaded = holder.getModule(reference) as { module?: { provides?: IRefProviderDeclaration } } | undefined;
      return loaded?.module?.provides ?? null;
    } catch {
      // fallback: an unloaded or failed provider tile yields no declaration
      return null;
    }
  }

  /** Read one reference against the tree by locating its provider lexically and querying its adapter. */
  static read(options: IReadRefOptions): unknown {
    const { page, consumerId, ref, holder, views, route } = options;
    const parsed = parseRef(ref.$ref);
    if (!parsed) return undefined;
    const found = RefTreeResolver.find({
      root: page,
      consumerId,
      name: parsed.name,
      declarationOf: (reference) => RefValueReader.declarationOf(holder, reference),
    });
    if (!found) return undefined;
    try {
      return found.provides.refs.read(found.node.settings ?? {}, parsed.key, { view: views[parsed.name] ?? null, route });
    } catch {
      // fallback: a provider adapter bug must not take the consumer down with it
      return undefined;
    }
  }
}

/** @deprecated Use RefValueReader.declarationOf(...) instead. */
export function declarationOf(holder: ITilesHolder | null, reference: string): IRefProviderDeclaration | null {
  return RefValueReader.declarationOf(holder, reference);
}

/** @deprecated Use RefValueReader.read(...) instead. */
export function readRef(
  ...args: [
    page: IRefTreeNode,
    consumerId: string,
    ref: IRefValue,
    holder: ITilesHolder | null,
    views: Readonly<Record<string, unknown>>,
    route: IRouteMatch | null,
  ]
): unknown {
  const [page, consumerId, ref, holder, views, route] = args;
  return RefValueReader.read({ page, consumerId, ref, holder, views, route });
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
 * Subscribed to the page and to the editor's views so provider edits reach consumers.
 */
export function useResolvedSettings(nodeId: string, raw: Record<string, unknown>): Record<string, unknown> {
  const di = useDi(DI_CONTAINER_TOKEN);
  const hasRefs = useMemo(() => Object.values(raw).some(isRefValue), [raw]);
  const manager = di.hasByToken(PAGE_MANAGER_TOKEN) ? di.getByToken(PAGE_MANAGER_TOKEN) : null;
  const views = di.hasByToken(REF_VIEWS_TOKEN) ? di.getByToken(REF_VIEWS_TOKEN) : null;
  const holder = di.hasByToken(TILES_HOLDER_TOKEN) ? di.getByToken(TILES_HOLDER_TOKEN) : null;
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
      const value = RefValueReader.read({ page, consumerId: nodeId, ref, holder, views: viewSnapshot, route });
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
