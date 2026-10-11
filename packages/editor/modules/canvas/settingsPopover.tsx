// The selected block's settings, over the canvas: beside the block where there is room
// (popoverPlacement.ts). A grip in the popover's free corner resizes it; the size the author
// settles on is their wish for every popover after (popoverSize.ts), fitted to the room each
// one gets. The same NodeSettings a settings panel would show — the canvas only decides where
// it goes and how big it may be.
//
// The wish is a LEAST size: a form with more in it grows taller, up to the room there is, and a
// form with a wide field (a paragraph's text, `data-wide-field`) widens the card for it — the
// popover tells the canvas what its content asks for (`onContent`), the canvas places it. The
// rest of the form keeps the wished width (canvas.css), so a wide text does not stretch a select.
//
// ONE PIECE WITH THE SELECTION: laid against the block (popoverPlacement.ts), the popover wears the
// selection's square blue frame, and along the stretch where it joins the block's frame (the seam)
// it draws none — its body covers the frame's edge there, so the two read as one shape. A popover
// docked in the corner, or above the block's tags, is a frame of its own all round.
//
// TABS: the settings come in sections that name their tab (settingsTabs.ts) — Main, Styles, Other.
// The popover shows one tab at a time, and the tab bar only when there is more than one; the
// author's last pick is the tab every popover after opens on, where the block has it.
import { useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import type { EditingSession, IEditingState } from '@mosetta/content';
import { NodeSettings } from '../content/nodeSettings';
import type { IPopoverPlacement, ISeam } from './popoverPlacement';
import { DEFAULT_POPOVER_SIZE, gripCornerOf, resizeBox, type IPopoverSize, type IResizedBox } from './popoverSize';
import { readSettingsTab, SETTINGS_TABS, shownTab, tabOf, tabsIn, writeSettingsTab, type TSettingsTab } from './settingsTabs';

/**
 * The localStorage of the WINDOW this renders in — not the bare global, which in a host running the
 * tree in another realm (a test's jsdom window) is someone else's — or null where reading it throws
 * (blocked site data, sandboxing).
 */
function storageOrNull(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

const nameOf = (reference: string) => /_n_(.+?)_v_/.exec(reference)?.[1] ?? reference;

interface IDrag {
  /** the placement at the grab: the edges opposite the grip stay where they were */
  readonly placement: IPopoverPlacement;
  readonly start: { readonly width: number; readonly height: number };
  readonly from: { readonly x: number; readonly y: number };
  /** client pixels per stage pixel (an emulated viewport scales the stage) */
  readonly scale: number;
  readonly box: IResizedBox;
}

/** what the form inside asks for: its height with room enough, and whether it holds a wide field */
export interface IPopoverContent {
  readonly height: number;
  readonly wide: boolean;
}

/** the popover's frame, edge by edge: whole, but for the seam — two stretches around it */
function FrameEdges({ seam }: { seam: ISeam | null | undefined }) {
  const along = (edge: 'top' | 'bottom' | 'left' | 'right') => {
    const vertical = edge === 'left' || edge === 'right';
    const base: CSSProperties = vertical ? { [edge]: 0, top: 0, bottom: 0 } : { [edge]: 0, left: 0, right: 0 };
    if (seam?.edge !== edge) return [<span key={edge}
                                           className={`canvas-view__settings-edge canvas-view__settings-edge--${vertical ? 'v' : 'h'}`}
                                           style={base} />];
    const head: CSSProperties = vertical ? { [edge]: 0, top: 0, height: `${seam.from}px` } : { [edge]: 0, left: 0, width: `${seam.from}px` };
    const tail: CSSProperties = vertical ? { [edge]: 0, top: `${seam.to}px`, bottom: 0 } : { [edge]: 0, left: `${seam.to}px`, right: 0 };
    return [
      <span key={`${edge}-head`}
            className={`canvas-view__settings-edge canvas-view__settings-edge--${vertical ? 'v' : 'h'}`}
            style={head} />,
      <span key={`${edge}-tail`}
            className={`canvas-view__settings-edge canvas-view__settings-edge--${vertical ? 'v' : 'h'}`}
            style={tail} />,
    ];
  };
  return <>{[...along('top'), ...along('right'), ...along('bottom'), ...along('left')]}</>;
}

export function SettingsPopover({ session, state, hidden, placement, size, onResize, onContent, onClose, seam, seamGhost, stage, reference }: {
  session: EditingSession;
  state: IEditingState;
  /** out of the way for a moment (the page scrolls, the block is out of sight) — kept, not closed */
  hidden: boolean;
  placement: IPopoverPlacement;
  /** the author's wished size; the placement already fitted its width */
  size: IPopoverSize;
  onResize(size: IPopoverSize): void;
  onContent(content: IPopoverContent): void;
  /** the settings put away — the block stays selected */
  onClose(): void;
  /** where the popover joins the block's frame — no border of its own there */
  seam?: ISeam | null;
  /** the place under the block, when the popover lies there: it rides on the seam, in the head */
  seamGhost?: ReactNode;
  stage: { width: number; height: number };
  reference: string;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<IDrag | null>(null);
  // the tabs the sections fill, and the one the author picked last
  const [tabs, setTabs] = useState<readonly TSettingsTab[]>([]);
  const [wishedTab, setWishedTab] = useState<TSettingsTab>(() => readSettingsTab(storageOrNull()));
  const tab = shownTab(tabs, wishedTab);
  const pickTab = (next: TSettingsTab) => {
    setWishedTab(next);
    writeSettingsTab(storageOrNull(), next);
  };
  const place = drag?.placement ?? placement;
  const corner = gripCornerOf(place);
  // the wished height is the least one; more content grows the card, up to the room there is
  const least = size.height !== null ? Math.min(size.height, placement.maxHeight) : undefined;
  const style: CSSProperties & Record<'--settings-wish-width', string> = {
    left: `${drag ? drag.box.x : placement.x}px`,
    width: `${drag ? drag.box.width : placement.width}px`,
    maxHeight: `${place.maxHeight}px`,
    ...(drag ? { height: `${drag.box.height}px` } : least !== undefined ? { minHeight: `${least}px` } : {}),
    top: `${place.y}px`,
    ...(place.fromBottom ? { transform: 'translateY(-100%)' } : {}),
    // the width the author wished for: what the form's ordinary controls keep (canvas.css)
    '--settings-wish-width': `${size.width}px`,
  };

  // what the content asks for, told whenever it changes: the height it would take with room (the
  // card's own chrome plus the whole scrolled body) and whether a wide field is on the tab shown —
  // and which tabs its sections fill, as the mounted form comes and changes
  useLayoutEffect(() => {
    const root = rootRef.current;
    const body = bodyRef.current;
    if (!root || !body) return undefined;
    let told: IPopoverContent | null = null;
    const tell = () => {
      const found = tabsIn(body);
      setTabs((prev) => (prev.join('|') === found.join('|') ? prev : found));
      const showing = body.getAttribute('data-settings-tab');
      const wide = [...body.querySelectorAll('[data-wide-field]')].some((field) => !showing || tabOf(field) === showing);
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
    // the tab shown is an attribute of the body: switching it is a change of content too
    mutations?.observe(body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-settings-tab'] });
    return () => {
      resize?.disconnect();
      mutations?.disconnect();
    };
  }, [onContent]);

  const grab = (e: ReactPointerEvent<HTMLDivElement>) => {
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
  const follow = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag) return;
    const delta = { dx: (e.clientX - drag.from.x) / drag.scale, dy: (e.clientY - drag.from.y) / drag.scale };
    setDrag({ ...drag, box: resizeBox(drag.placement, drag.start, delta, stage) });
  };
  const release = () => {
    if (!drag) return;
    onResize({ width: Math.round(drag.box.width), height: Math.round(drag.box.height) });
    setDrag(null);
  };

  return (
    <div ref={rootRef}
         className={`canvas-view__settings${drag ? ' canvas-view__settings--resizing' : ''}${corner.vertical === 'top' ? ' canvas-view__settings--grip-top' : ''}${hidden ? ' canvas-view__settings--hidden' : ''}${seam ? ' canvas-view__settings--joined' : ''}`}
         style={style}
         data-test-id="canvas-settings"
         data-settings-hidden={hidden || undefined}
         data-settings-side={placement.side}
         data-settings-seam={seam?.edge}
         // the canvas's own pointer and key handling is for the page, not for the form
         onMouseDown={(e) => e.stopPropagation()}>
      <FrameEdges seam={drag ? null : seam} />
      <div className="canvas-view__settings-head">
        <span className="canvas-view__settings-name">{nameOf(reference)}</span>
        <span className="canvas-view__settings-id">{state.selectedNodeId}</span>
        {seamGhost ? <span className="canvas-view__settings-seam-ghost">{seamGhost}</span> : null}
        <button type="button"
                className="canvas-view__settings-action"
                data-test-id="canvas-settings-close"
                data-tooltip="Put the settings away — the block stays selected"
                aria-label="Close settings"
                onClick={onClose}>
          ×
        </button>
      </div>
      {tabs.length > 1 ? (
        <div className="canvas-view__settings-tabs"
             role="tablist"
             aria-label="Settings">
          {SETTINGS_TABS.filter((entry) => tabs.includes(entry.id)).map((entry) => (
            <button key={entry.id}
                    type="button"
                    role="tab"
                    className={`canvas-view__settings-tab${entry.id === tab ? ' canvas-view__settings-tab--on' : ''}`}
                    data-test-id="canvas-settings-tab"
                    data-tab={entry.id}
                    data-tooltip={entry.hint}
                    aria-selected={entry.id === tab}
                    onClick={() => pickTab(entry.id)}>
              {entry.label}
            </button>
          ))}
        </div>
      ) : null}
      <div ref={bodyRef}
           className="canvas-view__settings-body"
           data-settings-tab={tab}>
        <NodeSettings session={session}
                      state={state} />
      </div>
      <div className={`canvas-view__settings-grip canvas-view__settings-grip--${corner.vertical}-${corner.horizontal}`}
           data-test-id="canvas-settings-grip"
           data-tooltip="Drag to resize the settings — the size is remembered · double-click for the default"
           aria-hidden="true"
           onPointerDown={grab}
           onPointerMove={follow}
           onPointerUp={release}
           onPointerCancel={release}
           onDoubleClick={() => onResize(DEFAULT_POPOVER_SIZE)}>
        <svg viewBox="0 0 10 10">
          <path d="M9 3L3 9M9 6.5L6.5 9"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.2"
                strokeLinecap="round" />
        </svg>
      </div>
    </div>
  );
}
