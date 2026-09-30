import type { TDockSide } from '@mosetta/ui';

export type TDockPosition = TDockSide;

/**
 * Ask a dock to bring an AUTHORED panel forward:
 * `window.dispatchEvent(new CustomEvent(DOCK_FOCUS_EVENT, { detail: { slot: 'palette' } }))`.
 *
 * A window event rather than an API: whoever needs the panel is another module — often from
 * another package — and the dock must stay a generic layout block, with no idea who is asking or
 * what lives in the panel. A panel the user has closed is re-created, an inactive tab is
 * activated. (`slot` is the panel's ID — the field name predates the slot-free dock and stays
 * for wire compatibility; richer asks go through the DI contract, `@mosetta/ui` DockLayout.)
 */
export const DOCK_FOCUS_EVENT = 'mosetta-ui:dock-focus';

export interface IDockFocusDetail {
  readonly slot: string;
}

/**
 * Ask a dock to ARRANGE a working set of AUTHORED panels by id: the primary is found (or created
 * beside the widest group) and ends up active; companions are found and activated — unless that
 * would cover the primary — or created at their declared sides. Reference-carrying wants go
 * through the DI contract (DockLayout.arrange); the event stays for id-only askers.
 */
export const DOCK_ARRANGE_EVENT = 'mosetta-ui:dock-arrange';

export interface IDockArrangeDetail {
  readonly primary: string;
  readonly companions?: readonly string[];
}

/**
 * One panel of the AUTHORED first-visit set: which CHILD subtree fills it (children carry no
 * slots — the dock's children are simply a list of potential tab contents), what the tab is
 * called and where its side is. Everything past the first visit is the user's arrangement and
 * dynamic tabs — both ride the address bar's query parameter, references included.
 */
export interface IDockPanel {
  /** the panel's stable id — what focus/arrange events and the layout preference key on */
  readonly id: string;
  /** the id of the dock CHILD NODE whose subtree renders inside this panel */
  readonly child: string;
  readonly title: string;
  readonly dock: TDockPosition;
  /**
   * Not opened by the default layout — the panel exists only when asked for (focus/arrange).
   * The first visit shows the minimal set; the working set arrives with the work.
   */
  readonly onDemand?: boolean;
  /**
   * A TAB of that panel's group instead of a split of its own (Prefabs beside Pages): whenever
   * this panel is created — the first visit or brought back — and that panel is open, it joins
   * that panel's group, behind it.
   */
  readonly tabWith?: string;
}

export interface IDockSettings {
  /**
   * The USER's arrangement (drag/resize/close/open-by-reference) rides the address bar as the
   * QUERY PARAMETER of this name (compact grammar: @mosetta/ui dockArrangement) — layout is a
   * preference the URL carries, NOT content. The AUTHORED panel set comes from settings +
   * children; a stale tab naming an unknown authored panel dissolves on restore, while dynamic
   * tabs (blank ones and opened components) are legitimate at any time. Two docks of one page
   * must not share a name — they would fight over the parameter.
   */
  readonly storageKey: string;
  readonly panels: IDockPanel[];
  /** the dock CHILD rendered when the last tab closes AND inside every fresh blank tab */
  readonly emptyChild?: string;
  /** the dock CHILD rendered in every tab row's right corner (e.g. a "new tab" button) */
  readonly tabActionsChild?: string;
}
