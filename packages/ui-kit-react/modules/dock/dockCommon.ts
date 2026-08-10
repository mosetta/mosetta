export type TDockPosition = 'left' | 'right' | 'bottom' | 'center';

/**
 * Ask a dock to bring a panel forward:
 * `window.dispatchEvent(new CustomEvent(DOCK_FOCUS_EVENT, { detail: { slot: 'palette' } }))`.
 *
 * A window event rather than an API: whoever needs the panel is another module — often from
 * another package — and the dock must stay a generic layout block, with no idea who is asking or
 * what lives in the panel. A panel the user has closed is re-created, an inactive tab is activated.
 */
export const DOCK_FOCUS_EVENT = 'distrojs-ui:dock-focus';

export interface IDockFocusDetail {
  readonly slot: string;
}

/**
 * Ask a dock to ARRANGE a working set: the PRIMARY panel is found (or created beside the widest
 * column) and ends up active; every companion is found and activated — unless activating it would
 * cover the primary (same group) — or created at its declared side of the primary's column:
 * the first panel of a side takes the column's TOP row, the rest take the BOTTOM. The dock offers
 * this desired arrangement; the user's drags remain free and persist over it.
 */
export const DOCK_ARRANGE_EVENT = 'distrojs-ui:dock-arrange';

export interface IDockArrangeDetail {
  readonly primary: string;
  readonly companions?: readonly string[];
}

export interface IDockPanel {
  /** tree children with this slot render inside the panel */
  readonly slot: string;
  readonly title: string;
  readonly dock: TDockPosition;
  /**
   * Not opened by the default layout — the panel exists only when asked for (focus/arrange).
   * The first visit shows the minimal set; the working set arrives with the work.
   */
  readonly onDemand?: boolean;
}

export interface IDockSettings {
  /**
   * The USER's arrangement (drag/resize/close) persists under this localStorage key — layout is a
   * preference, NOT content. The PANEL SET comes from settings/children; a stored
   * arrangement mentioning a panel outside the declared set is discarded as stale.
   */
  readonly storageKey: string;
  readonly panels: IDockPanel[];
}
