import { useCallback, useEffect, useRef, useState } from 'react';
import { Errors } from '@mosetta/core';
import { DEFAULT_MEDIA_PAGE_SIZE, MediaLibraryClient } from './mediaModel';
import type { IMediaFilter, IMediaItem, IMediaPageResult } from './mediaModel';

export interface IMediaPagesState {
  readonly status: 'loading' | 'ready' | 'failed';
  readonly items: readonly IMediaItem[];
  readonly totalCount: number;
  readonly nextCursor: string | null;
  readonly loadingMore: boolean;
  readonly message: string;
}

export interface IUseMediaPagesResult {
  readonly state: IMediaPagesState;
  readonly loadMore: () => void;
  readonly refresh: () => void;
  readonly patchItem: (updated: IMediaItem) => void;
  readonly removeItem: (resourceId: string) => void;
}

export type TMediaItemLoad
  = | { readonly state: 'loading' }
  | { readonly state: 'failed'; readonly message: string }
  | { readonly state: 'ready'; readonly item: IMediaItem | null };

export interface IUseMediaItemResult {
  readonly load: TMediaItemLoad;
  readonly refresh: () => void;
}

const INITIAL_STATE: IMediaPagesState = {
  status: 'loading',
  items: [],
  totalCount: 0,
  nextCursor: null,
  loadingMore: false,
  message: '',
};

function mergePage(prev: IMediaPagesState, page: IMediaPageResult): IMediaPagesState {
  const seen = new Set(prev.items.map((x) => x.resourceId));
  const appended = page.items.filter((x) => !seen.has(x.resourceId));
  return {
    status: 'ready',
    items: [...prev.items, ...appended],
    totalCount: page.totalCount,
    nextCursor: page.nextCursor,
    loadingMore: false,
    message: '',
  };
}

function queryParams(filter: IMediaFilter, cursor?: string) {
  return {
    limit: DEFAULT_MEDIA_PAGE_SIZE,
    ...(cursor ? { cursor } : {}),
    query: filter.query,
    kind: filter.kind,
    publication: filter.publication,
    unused: filter.unused,
  };
}

/** Cursor-paginated media list hook coordinated with server-side filters and fuzzy search. */
export function useMediaPages(filter: IMediaFilter): IUseMediaPagesResult {
  const [state, setState] = useState<IMediaPagesState>(INITIAL_STATE);
  const [reloadTick, setReloadTick] = useState(0);
  const nextCursorRef = useRef<string | null>(null);
  const loadingMoreRef = useRef(false);
  const filterRef = useRef(filter);
  filterRef.current = filter;

  useEffect(() => {
    const controller = new AbortController();
    nextCursorRef.current = null;
    loadingMoreRef.current = false;
    setState((prev) => ({ ...prev, status: 'loading', loadingMore: false, message: '' }));

    const run = async (): Promise<void> => {
      try {
        const page = await MediaLibraryClient.listPage(queryParams(filter), controller.signal);
        if (controller.signal.aborted) return;
        nextCursorRef.current = page.nextCursor;
        setState({
          status: 'ready',
          items: page.items,
          totalCount: page.totalCount,
          nextCursor: page.nextCursor,
          loadingMore: false,
          message: '',
        });
      } catch (error) {
        if (controller.signal.aborted) return;
        setState((prev) => ({ ...prev, status: 'failed', loadingMore: false, message: Errors.toError(error).message }));
      }
    };

    const delay = filter.query.trim().length > 0 ? 150 : 0;
    const timer = delay > 0 ? window.setTimeout(() => void run(), delay) : null;
    if (delay === 0) void run();
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      controller.abort();
    };
  }, [filter.query, filter.kind, filter.publication, filter.unused, reloadTick]);

  const loadMore = useCallback((): void => {
    const cursor = nextCursorRef.current;
    if (!cursor || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    setState((prev) => ({ ...prev, loadingMore: true }));
    void MediaLibraryClient.listPage(queryParams(filterRef.current, cursor)).then(
      (page) => {
        loadingMoreRef.current = false;
        nextCursorRef.current = page.nextCursor;
        setState((prev) => mergePage(prev, page));
      },
      () => {
        loadingMoreRef.current = false;
        setState((prev) => ({ ...prev, loadingMore: false }));
      },
    );
  }, []);

  const refresh = useCallback((): void => setReloadTick((value) => value + 1), []);
  const patchItem = useCallback((updated: IMediaItem): void => {
    setState((prev) => ({
      ...prev,
      items: prev.items.map((item) => (item.resourceId === updated.resourceId ? updated : item)),
    }));
  }, []);
  const removeItem = useCallback((resourceId: string): void => {
    setState((prev) => ({
      ...prev,
      items: prev.items.filter((item) => item.resourceId !== resourceId),
      totalCount: Math.max(0, prev.totalCount - 1),
    }));
  }, []);

  return { state, loadMore, refresh, patchItem, removeItem };
}

/** Loads a single media asset by resourceId via action:'get' without scanning the library. */
export function useMediaItem(resourceId: string | null): IUseMediaItemResult {
  const [load, setLoad] = useState<TMediaItemLoad>({ state: 'loading' });
  const [request, setRequest] = useState(0);

  useEffect(() => {
    if (!resourceId) {
      setLoad({ state: 'ready', item: null });
      return undefined;
    }
    const controller = new AbortController();
    setLoad({ state: 'loading' });
    void MediaLibraryClient.get(resourceId, controller.signal).then(
      (item) => {
        if (!controller.signal.aborted) setLoad({ state: 'ready', item });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setLoad({ state: 'failed', message: Errors.toError(error).message });
      },
    );
    return () => controller.abort();
  }, [resourceId, request]);

  return { load, refresh: () => setRequest((value) => value + 1) };
}

export function readItemQueryParam(): string | null {
  if (typeof window === 'undefined') return null;
  const value = new URLSearchParams(window.location.search).get('item');
  return value && value.trim() ? value.trim() : null;
}

export function syncItemQueryParam(resourceId: string | null): void {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  const url = new URL(window.location.href);
  if (resourceId) url.searchParams.set('item', resourceId);
  else url.searchParams.delete('item');
  window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
}
