// The VIEWPORT SWITCH of the Canvas action bar: one of three widths for the page in the frame —
// Desktop, Tablet, Mobile. A radiogroup: the arrow keys walk the choices and check the one they
// land on; a click checks the one under the pointer.
import type { ReactElement } from 'react';
import { DesktopIcon, MobileIcon, TabletIcon } from './canvasToolbarIcons';
import { ViewportPresets } from './canvasViewportPresets';
import type { TViewportPreset } from './canvasViewportPresets';

const GLYPHS: Record<TViewportPreset, ReactElement> = { desktop: DesktopIcon, tablet: TabletIcon, mobile: MobileIcon };

/** the radio an arrow key steps to from `id` (wrapping past either end); null for any other key */
function steppedFrom(id: TViewportPreset, key: string): TViewportPreset | null {
  const order = ViewportPresets.ALL.map((preset) => preset.id);
  const at = order.indexOf(id);
  if (key === 'Home') return order[0];
  if (key === 'End') return order[order.length - 1];
  const step = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : key === 'ArrowLeft' || key === 'ArrowUp' ? -1 : 0;
  return step === 0 ? null : order[(at + step + order.length) % order.length];
}

export function ViewportSwitch({ preset, onPreset }: {
  readonly preset: TViewportPreset;
  readonly onPreset: (next: TViewportPreset) => void;
}): ReactElement {
  return (
    <div className="canvas-view__viewports"
         role="radiogroup"
         aria-label="Width of the preview"
         data-test-id="canvas-viewport-switch"
         onKeyDown={(e) => {
           const next = steppedFrom(preset, e.key);
           if (!next) return;
           e.preventDefault();
           onPreset(next);
           e.currentTarget.querySelector<HTMLElement>(`[data-viewport="${next}"]`)?.focus();
         }}>
      {ViewportPresets.ALL.map((choice) => {
        const on = choice.id === preset;
        return (
          <button key={choice.id}
                  type="button"
                  role="radio"
                  className={`canvas-view__viewport${on ? ' canvas-view__viewport--on' : ''}`}
                  data-test-id="canvas-viewport-preset"
                  data-viewport={choice.id}
                  data-tooltip={choice.hint}
                  aria-label={choice.label}
                  aria-checked={on}
                  tabIndex={on ? 0 : -1}
                  onClick={() => onPreset(choice.id)}>
            {GLYPHS[choice.id]}
          </button>
        );
      })}
    </div>
  );
}
