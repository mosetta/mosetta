import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DockviewApi } from 'dockview-react';
import type { IDockPanel } from '../tiles/dock/dockCommon';
import { DockQueryPersistence, type IQueryParamStore } from '../tiles/dock/dockQueryPersistence';

const PANELS: IDockPanel[] = [
  { id: 'canvas', child: 'c-canvas', title: 'Canvas', dock: 'center' },
  { id: 'tree', child: 'c-tree', title: 'Tree', dock: 'left' },
];

function createStubApi(options?: { failFromJson?: boolean; emptyToJson?: boolean }): {
  api: DockviewApi;
  triggerChange: () => void;
  fromJsonSpy: ReturnType<typeof vi.fn>;
  clearSpy: ReturnType<typeof vi.fn>;
  addPanelSpy: ReturnType<typeof vi.fn>;
  disposeSpy: ReturnType<typeof vi.fn>;
} {
  let listener: (() => void) | null = null;
  const disposeSpy = vi.fn();
  const fromJsonSpy = vi.fn(() => {
    if (options?.failFromJson) throw new Error('corrupt grid');
  });
  const clearSpy = vi.fn();
  const addPanelSpy = vi.fn();
  const api = {
    onDidLayoutChange: vi.fn((cb: () => void) => {
      listener = cb;
      return { dispose: disposeSpy };
    }),
    fromJSON: fromJsonSpy,
    clear: clearSpy,
    addPanel: addPanelSpy,
    getPanel: vi.fn(),
    toJSON: vi.fn(() => ({
      grid: {
        width: 1000,
        height: 600,
        orientation: 'HORIZONTAL',
        root: {
          type: 'branch',
          size: 1000,
          data: options?.emptyToJson
            ? []
            : [
              { type: 'leaf', size: 300, data: { id: '1', views: ['tree'], activeView: 'tree' } },
              { type: 'leaf', size: 700, data: { id: '2', views: ['canvas'], activeView: 'canvas' } },
            ],
        },
      },
      panels: {},
    })),
  } as unknown as DockviewApi;

  return {
    api,
    triggerChange: () => listener?.(),
    fromJsonSpy,
    clearSpy,
    addPanelSpy,
    disposeSpy,
  };
}

function createQueryStore(initial: Record<string, string> = {}): IQueryParamStore & {
  values: Map<string, string | null>;
  setSpy: ReturnType<typeof vi.fn>;
} {
  const values = new Map<string, string | null>(Object.entries(initial));
  const setSpy = vi.fn((key: string, value: string | null) => {
    values.set(key, value);
  });
  return {
    values,
    setSpy,
    get: (key) => values.get(key) ?? null,
    set: setSpy,
  };
}

describe('DockQueryPersistence', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('restores a valid saved arrangement via fromJSON', () => {
    const query = createQueryStore({ wb: '30:tree,canvas' });
    const { api, fromJsonSpy, addPanelSpy } = createStubApi();
    const persistence = new DockQueryPersistence({ query, storageKey: 'wb', panels: PANELS });

    persistence.attach(api, vi.fn());
    expect(fromJsonSpy).toHaveBeenCalledTimes(1);
    expect(addPanelSpy).not.toHaveBeenCalled();
  });

  it('clears and falls back to the default layout when fromJSON throws', () => {
    const query = createQueryStore({ wb: '30:tree,canvas' });
    const { api, fromJsonSpy, clearSpy, addPanelSpy } = createStubApi({ failFromJson: true });
    const persistence = new DockQueryPersistence({ query, storageKey: 'wb', panels: PANELS });

    persistence.attach(api, vi.fn());
    expect(fromJsonSpy).toHaveBeenCalledTimes(1);
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(addPanelSpy).toHaveBeenCalledTimes(2);
  });

  it('builds default layout and never writes when query is null (preview mode)', () => {
    const { api, triggerChange, addPanelSpy, fromJsonSpy } = createStubApi();
    const onChanged = vi.fn();
    const persistence = new DockQueryPersistence({ query: null, storageKey: 'wb', panels: PANELS });

    persistence.attach(api, onChanged);
    expect(fromJsonSpy).not.toHaveBeenCalled();
    expect(addPanelSpy).toHaveBeenCalledTimes(2);

    triggerChange();
    vi.advanceTimersByTime(500);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('coalesces bursts of layout changes into a single debounced write', () => {
    const query = createQueryStore();
    const { api, triggerChange } = createStubApi();
    const onChanged = vi.fn();
    const persistence = new DockQueryPersistence({ query, storageKey: 'wb', panels: PANELS, delayMs: 200 });

    persistence.attach(api, onChanged);
    triggerChange();
    vi.advanceTimersByTime(100);
    triggerChange();
    vi.advanceTimersByTime(100);
    expect(query.setSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(100);
    expect(query.setSpy).toHaveBeenCalledTimes(1);
    expect(query.setSpy).toHaveBeenCalledWith('wb', '30:tree,canvas');
    expect(onChanged).toHaveBeenCalledTimes(2);
  });

  it('writes null when the dock becomes empty so the query param is removed', () => {
    const query = createQueryStore({ wb: '30:tree,canvas' });
    const { api, triggerChange } = createStubApi({ emptyToJson: true });
    const persistence = new DockQueryPersistence({ query, storageKey: 'wb', panels: PANELS, delayMs: 50 });

    persistence.attach(api, vi.fn());
    triggerChange();
    vi.advanceTimersByTime(50);
    expect(query.setSpy).toHaveBeenCalledWith('wb', null);
  });

  it('cancels pending writes on suspend, re-arms on resume, and releases subscription on dispose', () => {
    const query = createQueryStore();
    const { api, triggerChange, disposeSpy } = createStubApi();
    const persistence = new DockQueryPersistence({ query, storageKey: 'wb', panels: PANELS, delayMs: 100 });

    persistence.attach(api, vi.fn());
    triggerChange();
    persistence.suspend();
    vi.advanceTimersByTime(200);
    expect(query.setSpy).not.toHaveBeenCalled();

    // Teardown bursts while suspended are ignored.
    triggerChange();
    vi.advanceTimersByTime(200);
    expect(query.setSpy).not.toHaveBeenCalled();

    // Resume (StrictMode remount) re-arms writes without losing subscription.
    persistence.resume();
    triggerChange();
    vi.advanceTimersByTime(100);
    expect(query.setSpy).toHaveBeenCalledTimes(1);

    persistence.dispose();
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });
});
