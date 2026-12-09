// Layer 2 multi-canvas session hub invariants:
// - `borrow(key)` on pointer hover is a no-op when `key` already holds non-borrowed focus,
//   preventing `release(key)` on pointer leave from snapping focus back to a hidden tab's anchor.
// - `hub.selection` follows `selectionStamp` increments only (never `retireSelection` or hover).
import { DiContainer, SingleDiToken } from '@mosetta/di';
import { EDITING_SESSION_TOKEN, EditingSession } from './editingSession';
import type { IEditingState } from './editingTypes';

/** the key of the session work starts in before any canvas has bound itself */
export const DEFAULT_EDITING_SESSION_KEY = 'default';

/** Hub of editing sessions behind a multi-canvas workbench with `active` and `selection` facades. */
export class EditingSessionHub {
  private readonly sessions = new Map<string, EditingSession>();

  private readonly activeListeners = new Set<() => void>();

  private readonly selectionListeners = new Set<() => void>();

  private readonly seenStamps = new Map<EditingSession, number>();

  private readonly watchers = new Map<EditingSession, () => void>();

  private currentKey = DEFAULT_EDITING_SESSION_KEY;

  private selectionKey = DEFAULT_EDITING_SESSION_KEY;

  readonly active: EditingSession;

  readonly selection: EditingSession;

  private views: Readonly<Record<string, unknown>> = {};

  private readonly viewListeners = new Set<() => void>();

  private borrowedKey: string | null = null;

  constructor() {
    const first = new EditingSession();
    this.sessions.set(this.currentKey, first);
    this.watch(first);
    this.active = this.facadeOver(() => this.currentSession(), this.subscribeActive, this.snapshotActive);
    this.selection = this.facadeOver(() => this.selectionSession(), this.subscribeSelection, this.snapshotSelection);
  }

  /** the session bound to `key`, if one exists — a LOOK, never a creation (nor an adoption) */
  peek(key: string): EditingSession | null {
    return this.sessions.get(key) ?? null;
  }

  /** one provider's view for the whole workbench (null clears it) */
  setView(name: string, view: unknown): void {
    const { [name]: old, ...rest } = this.views;
    void old;
    this.views = view == null ? rest : { ...this.views, [name]: view };
    for (const session of this.sessions.values()) session.setView(name, view);
    for (const listener of [...this.viewListeners]) listener();
  }

  readonly viewsSnapshot = (): Readonly<Record<string, unknown>> => this.views;

  readonly subscribeViews = (listener: () => void): (() => void) => {
    this.viewListeners.add(listener);
    return () => {
      this.viewListeners.delete(listener);
    };
  };

  /** the session bound to `key` — created on first ask, or ADOPTED from the default pool */
  sessionFor(key: string): EditingSession {
    const existing = this.sessions.get(key);
    if (existing) return existing;
    const unowned = this.sessions.get(DEFAULT_EDITING_SESSION_KEY);
    if (unowned && key !== DEFAULT_EDITING_SESSION_KEY) {
      this.sessions.delete(DEFAULT_EDITING_SESSION_KEY);
      this.sessions.set(key, unowned);
      if (this.currentKey === DEFAULT_EDITING_SESSION_KEY) this.currentKey = key;
      if (this.selectionKey === DEFAULT_EDITING_SESSION_KEY) this.selectionKey = key;
      return unowned;
    }
    const fresh = new EditingSession();
    for (const [name, view] of Object.entries(this.views)) fresh.setView(name, view);
    this.sessions.set(key, fresh);
    this.watch(fresh);
    return fresh;
  }

  /** make `key`'s session the ACTIVE one — the facade switches and tells every subscriber */
  activate(key: string): void {
    this.borrowedKey = null;
    const before = this.currentSession();
    const target = this.sessionFor(key);
    this.currentKey = key;
    if (target !== before) this.notifyActive();
  }

  /** Make `key` the active session AND the selection anchor. */
  focus(key: string): void {
    this.activate(key);
    if (this.selectionKey === key) return;
    this.selectionKey = key;
    this.notifySelection();
  }

  /** Hover borrows focus temporarily until released back to the selection anchor. */
  borrow(key: string): void {
    if (key === this.currentKey && this.borrowedKey === null) return;
    this.activate(key);
    this.borrowedKey = key;
  }

  /** the pointer left `key`'s canvas: a focus still on loan for it returns to the anchor */
  release(key: string): void {
    if (this.borrowedKey !== key) return;
    this.activate(this.selectionKey);
  }

  activeKey(): string {
    return this.currentKey;
  }

  anchorKey(): string {
    return this.selectionKey;
  }

  keys(): string[] {
    return [...this.sessions.keys()];
  }

  /** A canvas tab closed: its session leaves the hub and pointers fall back cleanly. */
  retire(key: string): void {
    const session = this.sessions.get(key);
    if (!session) return;
    this.sessions.delete(key);
    this.seenStamps.delete(session);
    this.watchers.get(session)?.();
    this.watchers.delete(session);
    if (this.borrowedKey === key) this.borrowedKey = null;
    if (this.sessions.size === 0) {
      const fresh = new EditingSession();
      this.sessions.set(DEFAULT_EDITING_SESSION_KEY, fresh);
      this.watch(fresh);
    }
    if (this.currentKey === key) {
      const remaining = [...this.sessions.entries()];
      const withDoc = remaining.find(([, held]) => held.snapshot().doc !== null);
      this.currentKey = (withDoc ?? remaining[0])[0];
      this.notifyActive();
    }
    if (this.selectionKey === key) {
      this.selectionKey = this.currentKey;
      this.notifySelection();
    }
  }

  private currentSession(): EditingSession {
    return this.sessions.get(this.currentKey)!;
  }

  private selectionSession(): EditingSession {
    return this.sessions.get(this.selectionKey) ?? this.currentSession();
  }

  private watch(session: EditingSession): void {
    this.seenStamps.set(session, session.snapshot().selectionStamp);
    this.watchers.set(session, session.subscribe(() => this.onSessionChanged(session)));
  }

  private onSessionChanged(session: EditingSession): void {
    const now = session.snapshot();
    const selectionChanged = this.seenStamps.get(session) !== now.selectionStamp;
    this.seenStamps.set(session, now.selectionStamp);
    const key = this.keyOf(session);
    if (selectionChanged && key !== null && key !== this.selectionKey) {
      this.selectionKey = key;
      this.notifySelection();
    } else if (key === this.selectionKey) {
      this.notifySelection();
    }
    if (key === this.currentKey) this.notifyActive();
  }

  private keyOf(session: EditingSession): string | null {
    for (const [key, held] of this.sessions) {
      if (held === session) return key;
    }
    return null;
  }

  private facadeOver(
    current: () => EditingSession,
    subscribe: EditingSession['subscribe'],
    snapshot: EditingSession['snapshot'],
  ): EditingSession {
    return new Proxy(current(), {
      get: (_target, prop) => {
        if (prop === 'subscribe') return subscribe;
        if (prop === 'snapshot') return snapshot;
        const target = current();
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    });
  }

  private notifyActive(): void {
    for (const listener of this.activeListeners) listener();
  }

  private notifySelection(): void {
    for (const listener of this.selectionListeners) listener();
  }

  private readonly snapshotActive = (): IEditingState => this.currentSession().snapshot();

  private readonly subscribeActive = (listener: () => void): (() => void) => {
    this.activeListeners.add(listener);
    return () => this.activeListeners.delete(listener);
  };

  private readonly snapshotSelection = (): IEditingState => this.selectionSession().snapshot();

  private readonly subscribeSelection = (listener: () => void): (() => void) => {
    this.selectionListeners.add(listener);
    return () => this.selectionListeners.delete(listener);
  };
}

export const EDITING_SESSION_HUB_TOKEN = new SingleDiToken<EditingSessionHub>('@mosetta/content/editing-session-hub');

/** Lazily register the session hub on first use in a DI container. */
export function ensureEditingSession(di: DiContainer): EditingSession {
  try {
    return di.getByToken(EDITING_SESSION_TOKEN);
  } catch {
    // fallback: container has not registered an editing session yet; seed a fresh hub
    const hub = new EditingSessionHub();
    di.registerValueOfToken(EDITING_SESSION_HUB_TOKEN, hub);
    di.registerValueOfToken(EDITING_SESSION_TOKEN, hub.active);
    return hub.active;
  }
}

/** the hub, where one exists — null in preview environments and anywhere pre-hub */
export function editingSessionHubOf(di: DiContainer): EditingSessionHub | null {
  return di.hasByToken(EDITING_SESSION_HUB_TOKEN) ? di.getByToken(EDITING_SESSION_HUB_TOKEN) : null;
}
