// A workbench tooltip sits below what it explains, flips above near the bottom, and never leaves
// the window.
import { describe, expect, it } from 'vitest';
import { placeTooltip } from '../../editor/modules/content/tooltipPlacement';

const view = { width: 1000, height: 600 };
const bubble = { width: 200, height: 40 };

describe('placeTooltip', () => {
  it('below the element, left edges aligned', () => {
    expect(placeTooltip({ left: 100, top: 50, bottom: 70 }, bubble, view)).toEqual({ left: 100, top: 76 });
  });

  it('above the element when there is no room below', () => {
    expect(placeTooltip({ left: 100, top: 560, bottom: 580 }, bubble, view)).toEqual({ left: 100, top: 514 });
  });

  it('pulled back inside the window at its right edge', () => {
    expect(placeTooltip({ left: 950, top: 50, bottom: 70 }, bubble, view).left).toBe(1000 - 8 - 200);
  });
});
