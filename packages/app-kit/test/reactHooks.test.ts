// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLocalStore,
  extractActionError,
  matchesHotkeyCombo,
  parseHotkeyCombo,
  useActionMutation,
  useClipboardCopy,
  useCursorList,
  useDebouncedValue,
  useHotkeys,
  useLocalStore,
  useRevisionSync,
} from '../src/react';
import type {
  IActionCacheInvalidator,
  IActionMutationState,
  IClipboardCopyState,
  ICursorListState,
  IKeyValueStorage,
  IRevisionSyncState,
  IStorageEventLike,
  IStorageEventTarget,
} from '../src/react';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function mount(element: ReturnType<typeof createElement>): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(element);
  });
  return container;
}

afterEach(() => {
  vi.useRealTimers();
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

function createMemoryStorage(): IKeyValueStorage & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key)! : null),
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function makeHttpError(props: Record<string, unknown>): Error {
  const message = typeof props.message === 'string' ? props.message : 'Error';
  return Object.assign(new Error(message), props);
}

describe('@mosetta/app-kit/react', () => {
  describe('useActionMutation & extractActionError', () => {
    it('tracks idle -> saving -> success and invalidates PM-0086 cache tags', async () => {
      const invalidated: (readonly string[])[] = [];
      const cache: IActionCacheInvalidator = {
        invalidateTags: (tags) => {
          invalidated.push(tags);
        },
      };
      let latest!: IActionMutationState<string, { readonly id: string }>;

      function Harness() {
        latest = useActionMutation({
          execute: (name: string) => Promise.resolve({ id: `created:${name}` }),
          cache,
          invalidateTags: ['pages', 'nav'],
        });
        return createElement('div', null, latest.status);
      }

      mount(createElement(Harness));
      expect(latest.status).toBe('idle');

      await act(async () => {
        const res = await latest.run('home');
        expect(res).toEqual({ ok: true, data: { id: 'created:home' } });
      });

      expect(latest.status).toBe('success');
      expect(latest.data).toEqual({ id: 'created:home' });
      expect(invalidated).toEqual([['pages', 'nav']]);

      act(() => latest.reset());
      expect(latest.status).toBe('idle');
    });

    it('detects 409 and 412 conflicts, extracts traceId, and invokes onConflict + invalidateOnConflict', async () => {
      const invalidated: (readonly string[])[] = [];
      const conflicts: string[] = [];
      const cache: IActionCacheInvalidator = {
        invalidateTags: (tags) => {
          invalidated.push(tags);
        },
      };
      let callCount = 0;
      let latest!: IActionMutationState<void, void>;

      function Harness() {
        latest = useActionMutation({
          execute: () => {
            callCount += 1;
            if (callCount === 1) {
              return Promise.reject(makeHttpError({
                status: 409,
                code: 'REVISION_CONFLICT',
                message: 'Stale draft',
                traceId: 'tr-409-abc',
                currentRevision: 7,
              }));
            }
            if (callCount === 2) {
              return Promise.reject(makeHttpError({
                code: 'SERVER_ACTION_HTTP_412',
                message: 'Precondition failed',
                details: { traceId: 'tr-412-xyz' },
              }));
            }
            return Promise.reject(makeHttpError({
              status: 500,
              code: 'INTERNAL_ERROR',
              message: 'Server down',
              headers: new Headers({ 'x-mosetta-trace-id': 'tr-500-hdr' }),
            }));
          },
          cache,
          invalidateTags: ['drafts'],
          invalidateOnConflict: true,
          onConflict: (err) => conflicts.push(`${err.status ?? err.code}:${err.traceId ?? ''}`),
        });
        return createElement('div', null, latest.status);
      }

      mount(createElement(Harness));

      await act(async () => {
        await latest.run(undefined);
      });
      expect(latest.status).toBe('conflict');
      expect(latest.isConflict).toBe(true);
      expect(latest.traceId).toBe('tr-409-abc');
      expect(latest.error?.currentRevision).toBe(7);

      await act(async () => {
        await latest.run(undefined);
      });
      expect(latest.status).toBe('conflict');
      expect(latest.traceId).toBe('tr-412-xyz');
      expect(latest.error?.status).toBe(412);
      expect(conflicts).toEqual(['409:tr-409-abc', '412:tr-412-xyz']);
      expect(invalidated).toEqual([['drafts'], ['drafts']]);

      await act(async () => {
        await latest.run(undefined);
      });
      expect(latest.status).toBe('error');
      expect(latest.isConflict).toBe(false);
      expect(latest.traceId).toBe('tr-500-hdr');

      expect(extractActionError('plain string').message).toBe('plain string');
    });
  });

  describe('useRevisionSync', () => {
    it('advances revision on save, catches 409 conflict with traceId, and recovers on reload()', async () => {
      const invalidated: (readonly string[])[] = [];
      const cache: IActionCacheInvalidator = { invalidateTags: (tags) => invalidated.push(tags) };
      const seenRevisions: number[] = [];
      let failConflict = false;
      let latest!: IRevisionSyncState<string, { readonly revision: number }>;

      function Harness() {
        latest = useRevisionSync({
          initialRevision: 3,
          cache,
          invalidateTags: ['doc'],
          save: (_body: string, expectedRevision: number) => {
            seenRevisions.push(expectedRevision);
            if (failConflict) {
              return Promise.reject(makeHttpError({
                status: 409,
                code: 'CONFLICT',
                message: 'Concurrent edit',
                traceId: 'tr-sync-9',
              }));
            }
            return Promise.resolve({ revision: expectedRevision + 1 });
          },
          revisionOf: (out) => out.revision,
          reload: () => Promise.resolve(10),
        });
        return createElement('div', null, `${latest.revision}:${latest.status}`);
      }

      mount(createElement(Harness));
      expect(latest.revision).toBe(3);

      await act(async () => {
        await latest.save('v1');
      });
      expect(seenRevisions).toEqual([3]);
      expect(latest.revision).toBe(4);
      expect(latest.status).toBe('success');

      failConflict = true;
      await act(async () => {
        await latest.save('v2');
      });
      expect(latest.isConflict).toBe(true);
      expect(latest.traceId).toBe('tr-sync-9');
      expect(latest.revision).toBe(4);

      await act(async () => {
        await latest.reload();
      });
      expect(latest.revision).toBe(10);
      expect(latest.isConflict).toBe(false);
      expect(latest.status).toBe('idle');
      expect(invalidated.length).toBeGreaterThanOrEqual(2);

      act(() => latest.syncRevision(12));
      expect(latest.revision).toBe(12);
    });
  });

  describe('useCursorList', () => {
    it('loads initial page, paginates with loadMore + keyOf dedupe, filters, searches, and refreshes', async () => {
      const calls: Array<{ cursor: string | null; search: string; filter: string }> = [];
      let latest!: ICursorListState<{ readonly id: string; readonly name: string }, string>;

      function Harness() {
        latest = useCursorList({
          initialFilter: 'all',
          keyOf: (item) => item.id,
          fetchPage: ({ cursor, search, filter }) => {
            calls.push({ cursor, search, filter });
            if (search === 'fail') {
              return Promise.reject(makeHttpError({ status: 503, code: 'UNAVAILABLE', message: 'Down' }));
            }
            if (!cursor) {
              return Promise.resolve({
                items: [{ id: '1', name: `${filter}:one` }, { id: '2', name: `${filter}:two` }],
                nextCursor: 'cur-2',
                total: 3,
              });
            }
            return Promise.resolve({
              items: [{ id: '2', name: 'duplicate-ignored' }, { id: '3', name: `${filter}:three` }],
              nextCursor: null,
              total: 3,
            });
          },
        });
        return createElement('div', null, String(latest.items.length));
      }

      mount(createElement(Harness));
      await act(async () => {
        await Promise.resolve();
      });
      expect(latest.items.map((i) => i.id)).toEqual(['1', '2']);
      expect(latest.hasMore).toBe(true);
      expect(latest.total).toBe(3);

      await act(async () => {
        await latest.loadMore();
      });
      expect(latest.items.map((i) => i.id)).toEqual(['1', '2', '3']);
      expect(latest.hasMore).toBe(false);

      act(() => {
        latest.setFilter('images');
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(latest.items[0].name).toBe('images:one');

      act(() => {
        latest.setSearch('fail');
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(latest.error?.code).toBe('UNAVAILABLE');

      act(() => {
        latest.setSearch('');
      });
      await act(async () => {
        await latest.refresh();
      });
      expect(latest.error).toBeNull();
      expect(calls.length).toBeGreaterThanOrEqual(4);
    });
  });

  describe('createLocalStore and useLocalStore', () => {
    it('validates stored values, recovers from corrupt JSON and quota errors, and syncs cross-tab storage events', () => {
      const storage = createMemoryStorage();
      const listeners = new Set<(event: IStorageEventLike) => void>();
      const fakeWindow: IStorageEventTarget = {
        localStorage: storage,
        addEventListener: (_type, fn) => listeners.add(fn),
        removeEventListener: (_type, fn) => listeners.delete(fn),
      };
      const isPrefs = (v: unknown): v is { readonly theme: 'dark' | 'light' } => (
        typeof v === 'object'
        && v !== null
        && ((v as { theme?: unknown }).theme === 'dark' || (v as { theme?: unknown }).theme === 'light')
      );

      storage.setItem('prefs', '{corrupt json');
      const store = createLocalStore<{ readonly theme: 'dark' | 'light' }>({
        key: 'prefs',
        fallback: { theme: 'dark' },
        validate: isPrefs,
        targetWindow: fakeWindow,
      });

      expect(store.getServerSnapshot()).toEqual({ theme: 'dark' });
      expect(store.get()).toEqual({ theme: 'dark' });

      storage.setItem('prefs', JSON.stringify({ theme: 'neon' }));
      expect(store.get()).toEqual({ theme: 'dark' });

      let rendered = '';
      let setter!: (next: { readonly theme: 'dark' | 'light' }) => void;
      let resetter!: () => void;

      function Harness() {
        const [prefs, setPrefs, resetPrefs] = useLocalStore(store);
        rendered = prefs.theme;
        setter = setPrefs;
        resetter = resetPrefs;
        return createElement('span', null, prefs.theme);
      }

      mount(createElement(Harness));
      expect(rendered).toBe('dark');

      act(() => setter({ theme: 'light' }));
      expect(rendered).toBe('light');
      expect(storage.getItem('prefs')).toBe('{"theme":"light"}');

      // Cross-tab update
      storage.setItem('prefs', '{"theme":"dark"}');
      act(() => {
        for (const fn of listeners) fn({ key: 'prefs' });
      });
      expect(rendered).toBe('dark');

      act(() => resetter());
      expect(storage.getItem('prefs')).toBeNull();
      expect(rendered).toBe('dark');

      // Storage write error resilience (QuotaExceededError)
      const failingStore = createLocalStore({
        key: 'quota',
        fallback: 0,
        storage: {
          getItem: () => {
            throw new DOMException('Denied', 'SecurityError');
          },
          setItem: () => {
            throw new DOMException('Quota', 'QuotaExceededError');
          },
          removeItem: () => {
            throw new DOMException('Denied', 'SecurityError');
          },
        },
        targetWindow: null,
      });
      expect(failingStore.get()).toBe(0);
      expect(failingStore.set((prev) => prev + 1)).toBe(1);
      failingStore.reset();
      expect(failingStore.get()).toBe(0);
    });
  });

  describe('useClipboardCopy, useHotkeys, and useDebouncedValue', () => {
    it('copies via navigator.clipboard, falls back on denial, and resets after delay', async () => {
      vi.useFakeTimers();
      const writeText = vi.fn().mockResolvedValue(undefined);
      let latest!: IClipboardCopyState;

      function Harness() {
        latest = useClipboardCopy({ resetDelayMs: 500, clipboard: { writeText }, doc: document });
        return createElement('div', null, latest.copied ? 'yes' : 'no');
      }

      mount(createElement(Harness));
      await act(async () => {
        const ok = await latest.copy('trace-123');
        expect(ok).toBe(true);
      });
      expect(latest.copied).toBe(true);
      expect(writeText).toHaveBeenCalledWith('trace-123');

      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(latest.copied).toBe(false);

      // Permission denied + execCommand unavailable -> error = true
      writeText.mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'));
      await act(async () => {
        const ok = await latest.copy('denied');
        expect(ok).toBe(false);
      });
      expect(latest.error).toBe(true);

      act(() => latest.reset());
      expect(latest.error).toBe(false);
    });

    it('matches Escape and Mod+K hotkeys and guards bare keys inside editable inputs', () => {
      const fired: string[] = [];

      function Harness() {
        useHotkeys([
          { combo: 'Escape', handler: () => fired.push('esc') },
          { combo: 'Mod+K', handler: () => fired.push('cmdk') },
          { combo: 'j', handler: () => fired.push('bare-j') },
        ], { target: document });
        return createElement('input', { 'data-test-id': 'field' });
      }

      const host = mount(createElement(Harness));
      const input = host.querySelector('input')!;

      act(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true }));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });

      expect(fired).toEqual(['cmdk', 'cmdk', 'bare-j', 'esc']);
      expect(matchesHotkeyCombo(new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, shiftKey: true }), parseHotkeyCombo('Ctrl+Shift+P'))).toBe(true);
    });

    it('debounces value updates and supports zero delay', () => {
      vi.useFakeTimers();
      let seen = '';

      function Harness({ value, delay }: { readonly value: string; readonly delay: number }) {
        seen = useDebouncedValue(value, delay);
        return createElement('span', null, seen);
      }

      mount(createElement(Harness, { value: 'a', delay: 200 }));
      expect(seen).toBe('a');

      act(() => {
        root!.render(createElement(Harness, { value: 'ab', delay: 200 }));
      });
      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(seen).toBe('a');

      act(() => {
        root!.render(createElement(Harness, { value: 'abc', delay: 200 }));
      });
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(seen).toBe('abc');

      act(() => {
        root!.render(createElement(Harness, { value: 'now', delay: 0 }));
      });
      expect(seen).toBe('now');
    });
  });
});
