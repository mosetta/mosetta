// Where a workbench tooltip goes (tooltips.tsx): below the element it explains, left edges
// aligned; above it when there is no room below; always inside the window. Viewport pixels.

/** the gap between the element and its bubble, and the least distance to the window's edge */
const GAP = 6;
const MARGIN = 8;

export function placeTooltip(
  anchor: { left: number; top: number; bottom: number },
  bubble: { width: number; height: number },
  view: { width: number; height: number },
): { left: number; top: number } {
  const below = anchor.bottom + GAP;
  const top = below + bubble.height <= view.height - MARGIN ? below : Math.max(MARGIN, anchor.top - GAP - bubble.height);
  const left = Math.max(MARGIN, Math.min(anchor.left, view.width - MARGIN - bubble.width));
  return { left, top };
}
