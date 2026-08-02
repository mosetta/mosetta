export type TDockPosition = 'left' | 'right' | 'bottom' | 'center';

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
