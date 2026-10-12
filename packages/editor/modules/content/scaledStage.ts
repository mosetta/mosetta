// A LIVE SPECIMEN in a card (the Distributions wall, a block's variants): the block's application
// mounted once the card comes into sight — a wall of applications all mounted at once would be paid
// for blocks nobody scrolls to — laid out at a stage width and scaled to the card's.
import { useEffect, useState } from 'react';
import type { RefObject } from 'react';
import type { DiContainer } from '@mosetta/di';
import { useMountedTree } from './useMountedTree';
import type { IMountSpec } from './mountedTree';

/** the width a specimen is laid out at — the card shows it scaled to its own width */
export const STAGE_WIDTH = 520;

/** whether the element has come into sight (with a margin) — once seen, always seen */
export function useSeen(element: RefObject<HTMLElement | null>): boolean {
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const target = element.current;
    if (!target || seen) return undefined;
    const view = target.ownerDocument.defaultView;
    if (!view?.IntersectionObserver) {
      setSeen(true);
      return undefined;
    }
    const watch = new view.IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
    }, { rootMargin: '200px' });
    watch.observe(target);
    return () => watch.disconnect();
  }, [element, seen]);
  return seen;
}

/**
 * The specimen's application in the stage the returned ref points at, laid out at `STAGE_WIDTH` and
 * scaled to `card`'s width: the scale to apply, and the height the card should give it.
 */
export function useScaledStage(card: RefObject<HTMLElement | null>, spec: IMountSpec | null, parentDi?: DiContainer): {
  stage: React.MutableRefObject<HTMLDivElement | null>;
  failed: boolean;
  scale: number;
  height: number;
} {
  const { ref: stage, failed } = useMountedTree(spec, parentDi);
  const [scale, setScale] = useState(0.5);
  const [height, setHeight] = useState(0);
  const mounted = spec !== null;
  useEffect(() => {
    const frame = card.current;
    const element = stage.current;
    if (!frame || !element || typeof ResizeObserver === 'undefined') return undefined;
    const measure = () => {
      const next = Math.min(1, frame.clientWidth / STAGE_WIDTH);
      setScale(next);
      setHeight(element.scrollHeight * next);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    observer.observe(frame);
    measure();
    return () => observer.disconnect();
  }, [card, stage, mounted]);
  return { stage, failed, scale, height };
}
