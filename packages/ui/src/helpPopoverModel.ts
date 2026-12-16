// Pure placement model for @mosetta/ui HelpPopover: where the small panel of a help point goes
// around its "?" button so that it stays inside the viewport.

export interface IHelpPopoverRect {
  readonly top: number;
  readonly left: number;
  readonly width: number;
  readonly height: number;
}

export interface IHelpPopoverSize {
  readonly width: number;
  readonly height: number;
}

export interface IHelpPopoverPlacement {
  readonly top: number;
  readonly left: number;
  readonly placement: 'bottom' | 'top';
}

/** the distance the panel keeps from the edges of the viewport */
const VIEWPORT_MARGIN = 8;
/** the distance between the button and the panel */
const PANEL_GAP = 6;

export class HelpPopoverModel {
  /**
   * Where the panel goes: under the button, over it when there is no room below, and never past
   * the edge of the viewport.
   */
  static placement(
    trigger: IHelpPopoverRect,
    panel: IHelpPopoverSize,
    viewport: IHelpPopoverSize,
  ): IHelpPopoverPlacement {
    const spaceBelow = viewport.height - trigger.top - trigger.height - VIEWPORT_MARGIN;
    const spaceAbove = trigger.top - VIEWPORT_MARGIN;
    const over = spaceBelow < panel.height + PANEL_GAP && spaceAbove > spaceBelow;
    const wantedTop = over
      ? trigger.top - PANEL_GAP - panel.height
      : trigger.top + trigger.height + PANEL_GAP;
    const lowestTop = Math.max(VIEWPORT_MARGIN, viewport.height - VIEWPORT_MARGIN - panel.height);
    const rightmostLeft = Math.max(VIEWPORT_MARGIN, viewport.width - VIEWPORT_MARGIN - panel.width);
    return {
      top: Math.max(VIEWPORT_MARGIN, Math.min(wantedTop, lowestTop)),
      left: Math.max(VIEWPORT_MARGIN, Math.min(trigger.left, rightmostLeft)),
      placement: over ? 'top' : 'bottom',
    };
  }
}
