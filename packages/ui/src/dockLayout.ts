// The DOCK LAYOUT CONTRACT: how content cooperates with a dock that hosts it — entirely OPTIONAL
// on both sides. The dock (a @distrojs/ui-kit-react block) registers a DockLayout in the page's
// DI container and hands each panel a scoped DockTab; content pulls them with `useDiOptional` and
// simply does nothing when they are absent (rendered outside any dock, or inside a dock that
// predates the contract). The contract lives HERE — in the shared base library — because DI
// tokens match by INSTANCE: both the dock and its guests must import the very same dependency
// artifact, and @distrojs/ui is the one library both already build against.
//
// A tab's CONTENT is a component reference, not a slot: the authored children of the dock are
// only the offered first-visit layout, and any module may ask the dock to open any component —
// which is how a page holding nothing but a dock and a blank-tab block winds itself up into a
// full workbench, click by click, the layout (references included) persisting as a preference.
import { DiContainer, SingleDiToken } from '@distrojs/di';

export type TDockSide = 'left' | 'right' | 'bottom' | 'center';

/** an open tab as the layout manager reports it */
export interface IDockTabInfo {
  readonly id: string;
  readonly title: string;
  /** the root reference of what the tab shows (an authored child's root, or the opened component) */
  readonly reference?: string;
  /** whatever the tab's content whispered about itself (setMeta) — e.g. the open draft id */
  readonly meta: Readonly<Record<string, unknown>>;
}

/** a panel of the AUTHORED first-visit set — what `open(id)` and the arrangement resolve first */
export interface IDockOpenable {
  readonly id: string;
  readonly title: string;
}

/** a component to open as a tab — the reference IS the tab's identity for find-or-open */
export interface IDockComponent {
  readonly reference: string;
  readonly title: string;
  readonly settings?: Record<string, unknown>;
}

export interface IDockOpenOptions {
  /** skip the find-by-reference dedupe: another INSTANCE of an already-open component */
  readonly fresh?: boolean;
  /** open as a tab of the group holding THIS tab (id), instead of the active group */
  readonly beside?: string;
}

/**
 * One wish of an arrangement: resolved in order — an OPEN tab by `id`, an open tab by
 * `reference`, the authored set by `id`, and finally `reference` opens the component fresh at
 * the wished side. A wish may carry only an `id` (authored sets), only a `reference`
 * (bootstrap from nothing), or both.
 */
export interface IDockWant {
  readonly id?: string;
  readonly reference?: string;
  readonly title?: string;
  readonly dock?: TDockSide;
  readonly settings?: Record<string, unknown>;
}

/**
 * The dock's layout manager: a DI service proxying the dock's own view api. The dock component
 * registers one instance per realm and re-attaches it on every re-mount; whoever needs to drive
 * the layout resolves it optionally and stays functional without it.
 */
export abstract class DockLayout {
  /** bring an AUTHORED panel forward by its id; a closed one is re-created at its declared side */
  abstract open(id: string): void;

  /** find a tab showing this component (activate), or open it as a fresh tab; returns the tab id */
  abstract openComponent(component: IDockComponent, options?: IDockOpenOptions): string | null;

  /** the offered arrangement: the primary beside the widest group, companions in their columns */
  abstract arrange(primary: IDockWant, companions?: readonly IDockWant[]): void;

  /** activate an OPEN tab by its id (see tabs()) */
  abstract activate(tabId: string): void;

  /** every open tab with its content-reported meta */
  abstract tabs(): IDockTabInfo[];

  /** the AUTHORED panel set — what `open(id)` can resolve without a reference */
  abstract openable(): IDockOpenable[];

  /** fires on every layout change (tabs opened/closed/moved); returns the unsubscribe */
  abstract onDidChange(listener: () => void): () => void;
}

export const DOCK_LAYOUT_TOKEN = new SingleDiToken<DockLayout>('DOCK_LAYOUT_TOKEN');

/**
 * The CURRENT TAB, scoped to a panel's content: the dock provides one per panel, so a module
 * can name its own tab after what it shows and report identity meta for tabs() lookups.
 */
export abstract class DockTab {
  abstract readonly id: string;

  abstract rename(title: string): void;

  /** merge identity facts about the content (e.g. { editingDraftId }) into the tab's meta */
  abstract setMeta(meta: Record<string, unknown>): void;

  /** fires when THIS tab becomes the active one of its group; returns the unsubscribe */
  abstract onDidActivate(listener: () => void): () => void;
}

export const DOCK_TAB_TOKEN = new SingleDiToken<DockTab>('DOCK_TAB_TOKEN');

/**
 * The TAB ROW a header-slotted control renders in (one instance per group): lets a "new tab"
 * button open things as tabs of ITS OWN row rather than at a declared side.
 */
export abstract class DockTabRow {
  abstract openHere(id: string): void;

  /** a FRESH tab in this row, rendering the dock's empty content — a blank page to start from */
  abstract openEmpty(): void;
}

export const DOCK_TAB_ROW_TOKEN = new SingleDiToken<DockTabRow>('DOCK_TAB_ROW_TOKEN');

/**
 * A container view with ONE extra token resolvable in it — how the dock scopes a DockTab (or a
 * DockTabRow) to a subtree without a parent-chaining container: every other call falls through
 * to the real container, privates intact (methods stay bound to it).
 */
function containerWith<T>(di: DiContainer, token: SingleDiToken<T>, value: T): DiContainer {
  return new Proxy(di, {
    get(target, prop) {
      if (prop === 'getByToken') {
        return (asked: unknown, scope?: unknown) => (token.isMe(asked)
          ? value
          : (target.getByToken as (t: unknown, s?: unknown) => unknown)(asked, scope));
      }
      if (prop === 'hasByToken') {
        return (asked: unknown) => token.isMe(asked) || (target.hasByToken as (t: unknown) => boolean)(asked);
      }
      const member = Reflect.get(target, prop, target) as unknown;
      return typeof member === 'function' ? (member as (...args: unknown[]) => unknown).bind(target) : member;
    },
  });
}

export function withDockTab(di: DiContainer, tab: DockTab): DiContainer {
  return containerWith(di, DOCK_TAB_TOKEN, tab);
}

export function withDockTabRow(di: DiContainer, row: DockTabRow): DiContainer {
  return containerWith(di, DOCK_TAB_ROW_TOKEN, row);
}
