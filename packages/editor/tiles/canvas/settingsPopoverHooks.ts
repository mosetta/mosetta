// Resize-drag and content-observer hooks for SettingsPopover.
import { useLayoutEffect, useState } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent, RefObject } from 'react';
import type { IPopoverPlacement } from './popoverPlacement';
import { PopoverSizeStore } from './popoverSize';
import type { IPopoverSize, IResizedBox } from './popoverSize';
import { SettingsTabCatalog } from './settingsTabs';
import type { TSettingsTab } from './settingsTabs';

export interface IPopoverContent {
  readonly height: number;
  readonly wide: boolean;
}

export interface IPopoverDrag {
  readonly placement: IPopoverPlacement;
  readonly start: { readonly width: number; readonly height: number };
  readonly from: { readonly x: number; readonly y: number };
  readonly scale: number;
  readonly box: IResizedBox;
}

export function usePopoverContentObserver(options: {
  readonly rootRef: RefObject<HTMLDivElement | null>;
  readonly bodyRef: RefObject<HTMLDivElement | null>;
  readonly onContent: (content: IPopoverContent) => void;
  readonly onLoading?: (loading: boolean) => void;
}): { loading: boolean; tabs: readonly TSettingsTab[] } {
  const { rootRef, bodyRef, onContent, onLoading } = options;
  const [loading, setLoading] = useState(true);
  const [tabs, setTabs] = useState<readonly TSettingsTab[]>([]);

  useLayoutEffect(() => onLoading?.(loading), [loading, onLoading]);
  useLayoutEffect(() => () => onLoading?.(false), [onLoading]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    const body = bodyRef.current;
    if (!root || !body) return undefined;
    let told: IPopoverContent | null = null;
    const tell = (): void => {
      setLoading(body.querySelector('[data-form-loading]') !== null);
      const found = SettingsTabCatalog.tabsIn(body);
      setTabs((prev) => (prev.join('|') === found.join('|') ? prev : found));
      const showing = body.getAttribute('data-settings-tab');
      const wide = [...body.querySelectorAll('[data-wide-field]')]
        .some((field) => !showing || SettingsTabCatalog.tabOf(field) === showing);
      const next = { height: root.offsetHeight - body.clientHeight + body.scrollHeight, wide };
      if (told && told.wide === next.wide && Math.abs(told.height - next.height) < 2) return;
      told = next;
      onContent(next);
    };
    tell();
    const view = root.ownerDocument.defaultView;
    const resize = view?.ResizeObserver ? new view.ResizeObserver(tell) : null;
    if (body.firstElementChild) resize?.observe(body.firstElementChild);
    const mutations = view?.MutationObserver ? new view.MutationObserver(tell) : null;
    mutations?.observe(body, {
      subtree: true, childList: true, attributes: true, attributeFilter: ['data-settings-tab', 'data-form-loading'],
    });
    return () => {
      resize?.disconnect();
      mutations?.disconnect();
    };
  }, [onContent]);

  return { loading, tabs };
}

export function usePopoverResizeDrag(options: {
  readonly rootRef: RefObject<HTMLDivElement | null>;
  readonly placement: IPopoverPlacement;
  readonly stage: { width: number; height: number };
  readonly onResize: (size: IPopoverSize) => void;
}): {
  readonly drag: IPopoverDrag | null;
  readonly grab: (e: ReactPointerEvent<HTMLDivElement>) => void;
  readonly follow: (e: ReactPointerEvent<HTMLDivElement>) => void;
  readonly release: () => void;
} {
  const { rootRef, placement, stage, onResize } = options;
  const [drag, setDrag] = useState<IPopoverDrag | null>(null);
  const grab = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const root = rootRef.current;
    if (!root || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const rect = root.getBoundingClientRect();
    const scale = placement.width > 0 && rect.width > 0 ? rect.width / placement.width : 1;
    const start = { width: placement.width, height: rect.height / scale };
    setDrag({ placement, start, from: { x: e.clientX, y: e.clientY }, scale, box: { x: placement.x, ...start } });
  };
  const follow = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (!drag) return;
    const delta = { dx: (e.clientX - drag.from.x) / drag.scale, dy: (e.clientY - drag.from.y) / drag.scale };
    setDrag({ ...drag, box: PopoverSizeStore.resizeBox({ placement: drag.placement, start: drag.start, delta, stage }) });
  };
  const release = (): void => {
    if (!drag) return;
    onResize({ width: Math.round(drag.box.width), height: Math.round(drag.box.height) });
    setDrag(null);
  };
  return { drag, grab, follow, release };
}

export function popoverRootStyle(options: {
  readonly drag: IPopoverDrag | null;
  readonly placement: IPopoverPlacement;
  readonly place: IPopoverPlacement;
  readonly size: IPopoverSize;
}): CSSProperties & Record<'--settings-wish-width', string> {
  const { drag, placement, place, size } = options;
  const least = size.height !== null ? Math.min(size.height, placement.maxHeight) : undefined;
  return {
    left: `${drag ? drag.box.x : placement.x}px`,
    width: `${drag ? drag.box.width : placement.width}px`,
    maxHeight: `${place.maxHeight}px`,
    ...(drag ? { height: `${drag.box.height}px` } : least !== undefined ? { minHeight: `${least}px` } : {}),
    top: `${place.y}px`,
    ...(place.fromBottom ? { transform: 'translateY(-100%)' } : {}),
    '--settings-wish-width': `${size.width}px`,
  };
}

export function popoverRootClass(flags: {
  readonly resizing: boolean;
  readonly gripTop: boolean;
  readonly concealed: boolean;
  readonly joined: boolean;
}): string {
  const classes = ['canvas-view__settings'];
  if (flags.resizing) classes.push('canvas-view__settings--resizing');
  if (flags.gripTop) classes.push('canvas-view__settings--grip-top');
  if (flags.concealed) classes.push('canvas-view__settings--hidden');
  if (flags.joined) classes.push('canvas-view__settings--joined');
  return classes.join(' ');
}
