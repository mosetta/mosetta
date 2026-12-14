// The canvas frame's own box, and whether the page's last measurement still describes it. The
// sheet (canvasStage.tsx) is the element the iframe fills: a ResizeObserver on it tells the link
// how big the frame is and measures the page again whenever that changes, and gives every
// measurement a test to pass — a viewport other than the frame's own was taken before the author
// switched the preset, and is not what the frame shows now.
import { useCallback, useEffect } from 'react';
import type { RefObject } from 'react';
import type { IPreviewViewport, TPreviewCommand } from '../previewBridge/previewBridgeCommon';
import { RESIZE_MEASURE_MS, STALE_GEOMETRY_MS, VIEWPORT_MATCH_PX } from './canvasOverlayModel';
import type { TViewportPreset } from './canvasViewportPresets';

/** the frame's own box as the page laid it out, in CSS pixels */
export interface IFrameSize {
  readonly width: number;
  readonly height: number;
}

/** whether a measurement describes the frame as it is laid out now */
export function frameFits(viewport: IPreviewViewport, frame: IFrameSize | null): boolean {
  // nothing laid out — a test DOM, or a canvas folded away: there is nothing to disagree with
  if (!frame || !frame.width || !frame.height) return true;
  return Math.abs(viewport.width - frame.width) <= VIEWPORT_MATCH_PX
    && Math.abs(viewport.height - frame.height) <= VIEWPORT_MATCH_PX;
}

/** the same box as before is not news: a resize observer repeats itself on every observe */
export function keepFrameSize(previous: IFrameSize | null, next: IFrameSize): IFrameSize {
  return previous && previous.width === next.width && previous.height === next.height ? previous : next;
}

/** Watches the frame's own box: a change is remembered at once, and the page is measured again. */
export function useFrameSizeWatch(options: {
  readonly sheet: RefObject<HTMLDivElement | null>;
  readonly frameSize: RefObject<IFrameSize | null>;
  readonly setFrameSize: (next: IFrameSize) => void;
  readonly connected: boolean;
  readonly command: (command: TPreviewCommand) => void;
}): void {
  const { sheet, frameSize, setFrameSize, connected, command } = options;
  const remember = useCallback((next: IFrameSize): void => {
    // the ref at once: a measurement may be judged before the render the state asks for
    frameSize.current = keepFrameSize(frameSize.current, next);
    setFrameSize(frameSize.current);
  }, [frameSize, setFrameSize]);
  useEffect(() => {
    const element = sheet.current;
    if (!element || typeof ResizeObserver === 'undefined') return undefined;
    let trailing: ReturnType<typeof setTimeout> | null = null;
    let last = 0;
    const measure = (): void => {
      last = performance.now();
      command({ t: 'measure' });
    };
    const observer = new ResizeObserver(() => {
      remember({ width: element.clientWidth, height: element.clientHeight });
      if (!connected) return;
      if (performance.now() - last > RESIZE_MEASURE_MS) measure();
      if (trailing !== null) clearTimeout(trailing);
      trailing = setTimeout(measure, RESIZE_MEASURE_MS);
    });
    observer.observe(element);
    return () => {
      if (trailing !== null) clearTimeout(trailing);
      observer.disconnect();
    };
  }, [sheet, remember, connected, command]);
}

/** The longest the overlay stays hidden for want of a fresh measurement: after it, what there is is drawn. */
export function useStaleFailsafe(options: {
  readonly stale: boolean;
  readonly preset: RefObject<TViewportPreset>;
  readonly setMeasured: (preset: TViewportPreset) => void;
}): void {
  const { stale, preset, setMeasured } = options;
  useEffect(() => {
    if (!stale) return undefined;
    const failsafe = window.setTimeout(() => setMeasured(preset.current), STALE_GEOMETRY_MS);
    return () => clearTimeout(failsafe);
  }, [stale, preset, setMeasured]);
}
