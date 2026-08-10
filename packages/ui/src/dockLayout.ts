// The DOCK LAYOUT CONTRACT: how content cooperates with a dock that hosts it — entirely OPTIONAL
// on both sides. The dock (a @distrojs/ui-kit-react block) registers a DockLayout in the page's
// DI container and hands each panel a scoped DockTab; content pulls them with `useDiOptional` and
// simply does nothing when they are absent (rendered outside any dock, or inside a dock that
// predates the contract). The contract lives HERE — in the shared base library — because DI
// tokens match by INSTANCE: both the dock and its guests must import the very same dependency
// artifact, and @distrojs/ui is the one library both already build against.
import { DiContainer, SingleDiToken } from '@distrojs/di';

/** an open tab as the layout manager reports it */
export interface IDockTabInfo {
  readonly id: string;
  readonly slot: string;
  readonly title: string;
  /** whatever the tab's content whispered about itself (setMeta) — e.g. the open draft id */
  readonly meta: Readonly<Record<string, unknown>>;
}

/** a panel that may be opened (the dock's declared set) — what a "new tab" menu lists */
export interface IDockOpenable {
  readonly slot: string;
  readonly title: string;
}

/**
 * The dock's layout manager: a DI service proxying the dock's own view api. The dock component
 * registers one instance per realm and re-attaches it on every re-mount; whoever needs to drive
 * the layout (open a panel, arrange the working set, activate a tab found by meta) resolves it
 * optionally and stays functional without it.
 */
export abstract class DockLayout {
  /** bring a panel forward; a closed one is re-created at its declared side */
  abstract open(slot: string): void;

  /** the offered arrangement: primary found-or-created beside the widest column, companions laid out */
  abstract arrange(primary: string, companions?: readonly string[]): void;

  /** activate an OPEN tab by its id (see tabs()) */
  abstract activate(tabId: string): void;

  /** every open tab with its content-reported meta */
  abstract tabs(): IDockTabInfo[];

  /** the declared panel set — everything a "new tab" menu may offer */
  abstract openable(): IDockOpenable[];
}

export const DOCK_LAYOUT_TOKEN = new SingleDiToken<DockLayout>('DOCK_LAYOUT_TOKEN');

/**
 * The CURRENT TAB, scoped to a panel's content: the dock provides one per panel, so a module
 * can name its own tab after what it shows and report identity meta for tabs() lookups.
 */
export abstract class DockTab {
  abstract readonly id: string;

  abstract readonly slot: string;

  abstract rename(title: string): void;

  /** merge identity facts about the content (e.g. { editingDraftId }) into the tab's meta */
  abstract setMeta(meta: Record<string, unknown>): void;

  /** fires when THIS tab becomes the active one of its group; returns the unsubscribe */
  abstract onDidActivate(listener: () => void): () => void;
}

export const DOCK_TAB_TOKEN = new SingleDiToken<DockTab>('DOCK_TAB_TOKEN');

/**
 * The TAB ROW a header-slotted control renders in (one instance per group): lets a "new tab"
 * button open a panel as a tab of ITS OWN row rather than at the panel's declared side.
 */
export abstract class DockTabRow {
  abstract openHere(slot: string): void;

  /** a FRESH tab in this row, rendering the dock's `empty` slot — a blank page to start from */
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
