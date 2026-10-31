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
// selection's square blue frame and laps over the block's own by its 2px — where the two meet (the
// seam) they share one line, the way a tab and its panel do.
//
// LOADING: the block's form is its module's, loaded when the settings open. Until it has arrived
// (the host marks it `data-form-loading`) the popover is laid out and measured but unseen, and the
// canvas turns the settings button meanwhile (`onLoading`): the card appears once, whole, where it
// stays — not a header in one place first and the full form in another a moment later.
//
// TABS: the settings come in sections that name their tab (settingsTabs.ts) — Main, Styles, Other.
// The popover shows one tab at a time, and the tab bar only when there is more than one; the
// author's last pick is the tab every popover after opens on, where the block has it.
//
// VERSION: the head names where the block comes from — its distribution and the version the page
// names — whatever tab is shown; a newer one deployed is marked beside it (the Main tab says how to
// move to it). A prefab is live and a tool's block runs at its latest: neither shows one. A block
// whose palette keeps drafts of it gets a menu there instead: the version the page names, or a draft
// — the page's draft keeps the choice, its previews show the draft's block (ADR-0076).
import { useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import type { EditingSession, IEditingState } from '@mosetta/content';
import type { IPlacedVersion } from '../content/catalogVersions';
import type { IPaletteDraft } from '../content/contentCommon';
import { draftLabel } from '../content/drafts';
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

const NO_DRAFTS: readonly IPaletteDraft[] = [];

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

/** the version menu's value for the version the page names */
const RELEASED = 'released';

/** where the block comes from — a menu of the version the page names and its drafts, where it has any */
function VersionHead({ placed, drafts, draft, onDraft }: {
  placed: IPlacedVersion;
  drafts: readonly IPaletteDraft[];
  draft: number | null;
  onDraft?(draft: number | null): void;
}) {
  const named = `${placed.namespace}@${placed.version}`;
  const newer = placed.newer ? <span className="canvas-view__settings-newer">{`↑ ${placed.newer}`}</span> : null;
  if (!onDraft || (!drafts.length && draft === null)) {
    return (
      <span className="canvas-view__settings-version"
            data-test-id="canvas-settings-version"
            data-newer={placed.newer ?? undefined}
            data-tooltip={placed.newer
              ? `This page uses ${placed.namespace} ${placed.version}; ${placed.newer} is out — the Main tab updates the block`
              : 'The tile palette and version this block comes from'}>
        {named}
        {newer}
      </span>
    );
  }
  return (
    <span className="canvas-view__settings-version canvas-view__settings-version--menu"
          data-test-id="canvas-settings-version"
          data-newer={placed.newer ?? undefined}
          data-draft={draft ?? undefined}>
      <select className={`canvas-view__settings-version-menu${draft === null ? '' : ' canvas-view__settings-version-menu--draft'}`}
              data-test-id="canvas-settings-version-menu"
              aria-label="Version of this block"
              data-tooltip="The version this page names, or a draft of it: a draft shows in this page's previews only, and the page publishes once the draft is released"
              value={draft === null ? RELEASED : String(draft)}
              onChange={(e) => onDraft(e.target.value === RELEASED ? null : Number(e.target.value))}>
        <option value={RELEASED}>{named}</option>
        <optgroup label="Drafts — not released">
          {drafts.map((d) => (
            <option key={d.n}
                    value={String(d.n)}>
              {draftLabel(d)}
            </option>
          ))}
          {draft !== null && !drafts.some((d) => d.n === draft)
            ? <option value={String(draft)}>{`draft ${draft} — no longer kept`}</option>
            : null}
        </optgroup>
      </select>
      {newer}
    </span>
  );
}

export function SettingsPopover({ session, state, hidden, placement, size, onResize, onContent, onLoading, onClose, seam, seamGhost, stage, reference, placed, drafts, draft, onDraft }: {
  session: EditingSession;
  state: IEditingState;
  /** out of the way for a moment (the page scrolls, the block is out of sight) — kept, not closed */
  hidden: boolean;
  placement: IPopoverPlacement;
  /** the author's wished size; the placement already fitted its width */
  size: IPopoverSize;
  onResize(size: IPopoverSize): void;
  onContent(content: IPopoverContent): void;
  /** whether the block's form is still on its way — the popover is unseen meanwhile */
  onLoading?(loading: boolean): void;
  /** the settings put away — the block stays selected */
  onClose(): void;
  /** where the popover joins the block's frame — one line shared with it there */
  seam?: ISeam | null;
  /** the place under the block, when the popover lies there: it rides on the seam, in the head */
  seamGhost?: ReactNode;
  stage: { width: number; height: number };
  reference: string;
  /** the distribution and version the block comes from, when it names one */
  placed?: IPlacedVersion | null;
  /** the drafts of the block its palette keeps, newest first */
  drafts?: readonly IPaletteDraft[];
  /** the draft the page's draft takes the block from, if any */
  draft?: number | null;
  /** takes the block from a draft (null: the version the page names) — none where the page is not edited */
  onDraft?(draft: number | null): void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<IDrag | null>(null);
  // the form on its way: unseen until it arrives (a block without a form arrives at once — the
  // first layout effect says so before anything is painted)
  const [loading, setLoading] = useState(true);
  // told in the same commit — the button stops turning as the card appears, not a tick later
  useLayoutEffect(() => onLoading?.(loading), [loading, onLoading]);
  useLayoutEffect(() => () => onLoading?.(false), [onLoading]);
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
      setLoading(body.querySelector('[data-form-loading]') !== null);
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
    // …and so is the form's arrival
    mutations?.observe(body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-settings-tab', 'data-form-loading'] });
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
         className={`canvas-view__settings${drag ? ' canvas-view__settings--resizing' : ''}${corner.vertical === 'top' ? ' canvas-view__settings--grip-top' : ''}${hidden || loading ? ' canvas-view__settings--hidden' : ''}${seam ? ' canvas-view__settings--joined' : ''}`}
         style={style}
         data-test-id="canvas-settings"
         data-settings-hidden={hidden || undefined}
         data-settings-loading={loading || undefined}
         aria-busy={loading || undefined}
         data-settings-side={placement.side}
         data-settings-seam={seam?.edge}
         // the canvas's own pointer and key handling is for the page, not for the form
         onMouseDown={(e) => e.stopPropagation()}>
      <div className="canvas-view__settings-head">
        <span className="canvas-view__settings-name">{nameOf(reference)}</span>
        <span className="canvas-view__settings-id">{state.selectedNodeId}</span>
        {placed ? <VersionHead placed={placed}
                               drafts={drafts ?? NO_DRAFTS}
                               draft={draft ?? null}
                               onDraft={onDraft} /> : null}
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
