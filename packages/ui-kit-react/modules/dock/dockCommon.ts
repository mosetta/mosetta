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

export interface IDockPanel {
  /** tree children with this slot render inside the panel */
  readonly slot: string;
  readonly title: string;
  readonly dock: TDockPosition;
}

export interface IDockSettings {
  /**
   * The USER's arrangement (drag/resize/close) persists under this localStorage key — layout is a
   * preference, NOT content. The PANEL SET comes from settings/children; a stored
   * arrangement for a different panel set is discarded.
   */
  readonly storageKey: string;
  readonly panels: IDockPanel[];
}
