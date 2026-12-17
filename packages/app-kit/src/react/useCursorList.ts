// Cursor-paginated list hook with search, filters, loadMore, refresh, and stale-request protection.
import { useCallback, useEffect, useRef, useState } from 'react';
import { extractActionError } from './actionError';
import type { IActionMutationError } from './actionError';

export interface ICursorPage<TItem> {
  readonly items: readonly TItem[];
  readonly nextCursor?: string | null;
  readonly total?: number;
}

export interface ICursorListQuery<TFilter> {
  readonly cursor: string | null;
  readonly search: string;
  readonly filter: TFilter;
  readonly signal: AbortSignal;
}

export interface IUseCursorListOptions<TItem, TFilter = undefined> {
  readonly fetchPage: (query: ICursorListQuery<TFilter>) => Promise<ICursorPage<TItem>>;
  readonly initialSearch?: string;
  readonly initialFilter?: TFilter;
  readonly autoLoad?: boolean;
  readonly keyOf?: (item: TItem) => string;
}

export interface ICursorListState<TItem, TFilter = undefined> {
  readonly items: readonly TItem[];
  readonly loading: boolean;
  readonly loadingMore: boolean;
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
  readonly total: number | undefined;
  readonly error: IActionMutationError | null;
  readonly search: string;
  readonly setSearch: (next: string) => void;
  readonly filter: TFilter;
  readonly setFilter: (next: TFilter | ((prev: TFilter) => TFilter)) => void;
  readonly loadMore: () => Promise<void>;
  readonly refresh: () => Promise<void>;
}

interface ICursorSnapshot<TItem> {
  readonly items: readonly TItem[];
  readonly nextCursor: string | null;
  readonly total: number | undefined;
  readonly loading: boolean;
  readonly loadingMore: boolean;
  readonly error: IActionMutationError | null;
}

function mergePageItems<TItem>(
  prev: readonly TItem[],
  incoming: readonly TItem[],
  keyOf?: (item: TItem) => string,
): readonly TItem[] {
  if (!keyOf) return [...prev, ...incoming];
  const seen = new Set(prev.map(keyOf));
  const out = [...prev];
  for (const item of incoming) {
    const key = keyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function initialCursorSnapshot<TItem>(autoLoad: boolean): ICursorSnapshot<TItem> {
  return { items: [], nextCursor: null, total: undefined, loading: autoLoad, loadingMore: false, error: null };
}

function applyLoadedPage<TItem>(
  prev: ICursorSnapshot<TItem>,
  page: ICursorPage<TItem>,
  options: { readonly append: boolean; readonly keyOf?: (item: TItem) => string },
): ICursorSnapshot<TItem> {
  return {
    items: options.append ? mergePageItems(prev.items, page.items, options.keyOf) : [...page.items],
    nextCursor: page.nextCursor ?? null,
    total: page.total !== undefined ? page.total : prev.total,
    loading: false,
    loadingMore: false,
    error: null,
  };
}

/**
 * Manages cursor-paginated data (`limit + 1` / opaque `nextCursor`), search, filters, `loadMore`,
 * and `refresh` with automatic cancellation of superseded requests.
 */
export function useCursorList<TItem, TFilter = undefined>(
  options: IUseCursorListOptions<TItem, TFilter>,
): ICursorListState<TItem, TFilter> {
  const autoLoad = options.autoLoad !== false;
  const [search, setSearch] = useState(options.initialSearch ?? '');
  const [filter, setFilter] = useState<TFilter>(options.initialFilter as TFilter);
  const [state, setState] = useState<ICursorSnapshot<TItem>>(() => initialCursorSnapshot<TItem>(autoLoad));

  const optionsRef = useRef(options);
  optionsRef.current = options;
  const queryRef = useRef({ search, filter });
  queryRef.current = { search, filter };
  const stateRef = useRef(state);
  stateRef.current = state;
  const seqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const loadPage = useCallback(async (cursor: string | null, append: boolean): Promise<void> => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = seqRef.current + 1;
    seqRef.current = seq;
    setState((prev) => ({ ...prev, loading: !append, loadingMore: append, error: null }));

    try {
      const page = await optionsRef.current.fetchPage({
        cursor,
        search: queryRef.current.search,
        filter: queryRef.current.filter,
        signal: controller.signal,
      });
      if (!mountedRef.current || seqRef.current !== seq || controller.signal.aborted) return;
      setState((prev) => applyLoadedPage(prev, page, { append, keyOf: optionsRef.current.keyOf }));
    } catch (caught) {
      if (controller.signal.aborted) return;
      // safe: surface non-aborted page load failure in hook error state
      if (!mountedRef.current || seqRef.current !== seq) return;
      setState((prev) => ({ ...prev, loading: false, loadingMore: false, error: extractActionError(caught) }));
    }
  }, []);

  const filterKey = JSON.stringify(filter);
  useEffect(() => {
    if (!autoLoad) return;
    void loadPage(null, false);
  }, [autoLoad, search, filterKey, loadPage]);

  const refresh = useCallback((): Promise<void> => loadPage(null, false), [loadPage]);
  const loadMore = useCallback(async (): Promise<void> => {
    const current = stateRef.current;
    if (!current.nextCursor || current.loading || current.loadingMore) return;
    await loadPage(current.nextCursor, true);
  }, [loadPage]);

  return {
    items: state.items,
    loading: state.loading,
    loadingMore: state.loadingMore,
    hasMore: state.nextCursor !== null,
    nextCursor: state.nextCursor,
    total: state.total,
    error: state.error,
    search,
    setSearch,
    filter,
    setFilter,
    loadMore,
    refresh,
  };
}
