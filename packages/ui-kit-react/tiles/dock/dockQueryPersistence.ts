// Query-parameter persistence coordinator for a dock instance: restores a saved arrangement
// from the URL on mount (falling back cleanly to the default layout) and debounces layout
// changes back to the address bar with an unmount stop guard.
import { DockArrangementCodec as WireDockArrangementCodec } from '@mosetta/ui';
import type { DockviewApi } from 'dockview-react';
import type { IDockPanel } from './dockCommon';
import { DockArrangementCodec } from './dockCodec';
import type { ISerializedDock } from './dockGeometry';

export interface IQueryParamStore {
  get(key: string): string | null;
  set(key: string, value: string | null): void;
}

export interface IDockPersistenceOptions {
  readonly query: IQueryParamStore | null;
  readonly storageKey: string;
  readonly panels: readonly IDockPanel[];
  readonly emptyChild?: string;
  readonly delayMs?: number;
}

const DEFAULT_PERSIST_DELAY_MS = 400;

/**
 * Coordinates restoring and trailing-debounced persisting of a dock's arrangement in URL query
 * parameters. Preview realms pass `query: null` so they neither restore nor mutate the address.
 */
export class DockQueryPersistence {
  private readonly delayMs: number;

  private timer: ReturnType<typeof setTimeout> | null = null;

  private layoutSubscription: { dispose(): void } | null = null;

  private suspended = false;

  constructor(private readonly options: IDockPersistenceOptions) {
    this.delayMs = options.delayMs ?? DEFAULT_PERSIST_DELAY_MS;
  }

  /** Re-arms persistence after a dev-mode double-effect cleanup/remount cycle. */
  resume(): void {
    this.suspended = false;
  }

  /** Cancels any pending debounced write and blocks writes during unmount teardown. */
  suspend(): void {
    this.suspended = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /**
   * Subscribes to layout changes BEFORE building/restoring so initial layout events still trigger
   * persistence, then restores from the query parameter or builds the default layout.
   */
  attach(api: DockviewApi, onChanged: () => void): void {
    this.layoutSubscription?.dispose();
    this.layoutSubscription = api.onDidLayoutChange(() => {
      this.schedulePersist(api);
      onChanged();
    });
    this.restoreOrBuildDefault(api);
  }

  /** Suspends writes and releases the dockview layout-change subscription. */
  dispose(): void {
    this.suspend();
    this.layoutSubscription?.dispose();
    this.layoutSubscription = null;
  }

  private schedulePersist(api: DockviewApi): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.suspended || !this.options.query) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.suspended || !this.options.query) return;
      const serialized = WireDockArrangementCodec.serialize(
        DockArrangementCodec.toArrangement(api.toJSON() as unknown as ISerializedDock),
      );
      // Emptying every panel serializes to null and removes the parameter so the next visit resets.
      this.options.query.set(this.options.storageKey, serialized);
    }, this.delayMs);
  }

  private restoreOrBuildDefault(api: DockviewApi): void {
    const wire = this.options.query
      ? WireDockArrangementCodec.parse(this.options.query.get(this.options.storageKey))
      : null;
    const stored = wire
      ? DockArrangementCodec.toDockviewJson(wire, {
        panels: this.options.panels,
        emptyChild: this.options.emptyChild,
      })
      : null;
    if (!stored) {
      DockArrangementCodec.buildDefaultLayout(api, this.options.panels);
      return;
    }
    try {
      api.fromJSON(stored as unknown as Parameters<DockviewApi['fromJSON']>[0]);
    } catch {
      // fallback: a half-restored grid keeps partial panels, so clear and rebuild the default layout
      api.clear();
      DockArrangementCodec.buildDefaultLayout(api, this.options.panels);
    }
  }
}
