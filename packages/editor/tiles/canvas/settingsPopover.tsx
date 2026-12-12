// The selected block's settings popover over the canvas: placed beside the block, resizable,
// tabbed, and showing the block's palette version or draft menu.
import { useRef, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import type { EditingSession, IEditingState } from '@mosetta/content';
import { parseBlueprintRef } from '@mosetta/runtime/naming';
import { Select } from '@mosetta/ui';
import '@mosetta/ui/select.css';
import type { IPlacedVersion } from '../content/catalogVersions';
import type { IPaletteDraft } from '../content/contentCommon';
import { draftLabel } from '../content/drafts';
import { NodeSettings } from '../content/nodeSettings';
import type { IPopoverPlacement, ISeam } from './popoverPlacement';
import { DEFAULT_POPOVER_SIZE, PopoverSizeStore } from './popoverSize';
import type { IPopoverSize } from './popoverSize';
import { SETTINGS_TABS, SettingsTabCatalog } from './settingsTabs';
import type { TSettingsTab } from './settingsTabs';
import {
  popoverRootClass,
  popoverRootStyle,
  usePopoverContentObserver,
  usePopoverResizeDrag,
} from './settingsPopoverHooks';
import type { IPopoverContent } from './settingsPopoverHooks';

export type { IPopoverContent };

const NO_DRAFTS: readonly IPaletteDraft[] = [];
const RELEASED = 'released';
const nameOf = (reference: string): string => parseBlueprintRef(reference)?.tile ?? reference;

export interface ISettingsPopoverProps {
  readonly session: EditingSession;
  readonly state: IEditingState;
  readonly hidden: boolean;
  readonly placement: IPopoverPlacement;
  readonly size: IPopoverSize;
  readonly onResize: (size: IPopoverSize) => void;
  readonly onContent: (content: IPopoverContent) => void;
  readonly onLoading?: (loading: boolean) => void;
  readonly onClose: () => void;
  readonly seam?: ISeam | null;
  readonly seamGhost?: ReactNode;
  readonly stage: { width: number; height: number };
  readonly reference: string;
  readonly placed?: IPlacedVersion | null;
  readonly drafts?: readonly IPaletteDraft[];
  readonly draft?: string | null;
  readonly onDraft?: (draft: string | null) => void;
}

function VersionHead({ placed, drafts, draft, onDraft }: {
  readonly placed: IPlacedVersion;
  readonly drafts: readonly IPaletteDraft[];
  readonly draft: string | null;
  readonly onDraft?: (draft: string | null) => void;
}): ReactElement {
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
  const options = [
    { value: RELEASED, label: named },
    ...drafts.map((d) => ({ value: d.id, label: draftLabel(d), group: 'Drafts — not released' })),
    ...(draft !== null && !drafts.some((d) => d.id === draft)
      ? [{ value: draft, label: `draft ${draft} — no longer kept`, group: 'Drafts — not released' }]
      : []),
  ];
  return (
    <span className="canvas-view__settings-version canvas-view__settings-version--menu"
          data-test-id="canvas-settings-version"
          data-newer={placed.newer ?? undefined}
          data-draft={draft ?? undefined}>
      <Select className={`canvas-view__settings-version-menu${draft === null ? '' : ' canvas-view__settings-version-menu--draft'}`}
              testId="canvas-settings-version-menu"
              ariaLabel="Version of this block"
              tooltip="The version this page names, or a draft of it: a draft shows in this page's previews only, and the page publishes once the draft is released"
              searchable={options.length > 5}
              value={draft === null ? RELEASED : draft}
              options={options}
              onChange={(next) => onDraft(next === RELEASED ? null : next)} />
      {newer}
    </span>
  );
}

function SettingsTabsBar({ tabs, activeTab, onPick }: {
  readonly tabs: readonly TSettingsTab[];
  readonly activeTab: TSettingsTab;
  readonly onPick: (next: TSettingsTab) => void;
}): ReactElement | null {
  if (tabs.length <= 1) return null;
  return (
    <div className="canvas-view__settings-tabs"
         role="tablist"
         aria-label="Settings">
      {SETTINGS_TABS.filter((entry) => tabs.includes(entry.id)).map((entry) => (
        <button key={entry.id}
                type="button"
                role="tab"
                className={`canvas-view__settings-tab${entry.id === activeTab ? ' canvas-view__settings-tab--on' : ''}`}
                data-test-id="canvas-settings-tab"
                data-tab={entry.id}
                data-tooltip={entry.id === activeTab ? undefined : entry.hint}
                aria-selected={entry.id === activeTab}
                onClick={() => onPick(entry.id)}>
          {entry.label}
        </button>
      ))}
    </div>
  );
}

export function SettingsPopover(props: ISettingsPopoverProps): ReactElement {
  const { session, state, hidden, placement, size, onResize, onContent, onLoading, onClose, seam, seamGhost, stage, reference, placed, drafts, draft, onDraft } = props;
  const rootRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const { loading, tabs } = usePopoverContentObserver({ rootRef, bodyRef, onContent, onLoading });
  const { drag, grab, follow, release } = usePopoverResizeDrag({ rootRef, placement, stage, onResize });

  const [wishedTab, setWishedTab] = useState<TSettingsTab>(() => SettingsTabCatalog.readSettingsTab(PopoverSizeStore.localStorageOrNull()));
  const tab = SettingsTabCatalog.shownTab(tabs, wishedTab);
  const pickTab = (next: TSettingsTab): void => {
    setWishedTab(next);
    SettingsTabCatalog.writeSettingsTab(PopoverSizeStore.localStorageOrNull(), next);
  };

  const place = drag?.placement ?? placement;
  const corner = PopoverSizeStore.gripCornerOf(place);
  const style = popoverRootStyle({ drag, placement, place, size });
  const rootClass = popoverRootClass({
    resizing: drag !== null,
    gripTop: corner.vertical === 'top',
    concealed: hidden || loading,
    joined: Boolean(seam),
  });

  return (
    <div ref={rootRef}
         className={rootClass}
         style={style}
         data-test-id="canvas-settings"
         data-settings-hidden={hidden || undefined}
         data-settings-loading={loading || undefined}
         aria-busy={loading || undefined}
         data-settings-side={placement.side}
         data-settings-seam={seam?.edge}
         onMouseDown={(e) => e.stopPropagation()}>
      <div className="canvas-view__settings-head">
        <span className="canvas-view__settings-name">{nameOf(reference)}</span>
        <span className="canvas-view__settings-id">{state.selectedNodeId}</span>
        {placed && (
          <VersionHead placed={placed}
                       drafts={drafts ?? NO_DRAFTS}
                       draft={draft ?? null}
                       onDraft={onDraft} />
        )}
        {seamGhost && <span className="canvas-view__settings-seam-ghost">{seamGhost}</span>}
        <button type="button"
                className="canvas-view__settings-action"
                data-test-id="canvas-settings-close"
                data-tooltip="Put the settings away — the block stays selected"
                aria-label="Close settings"
                onClick={onClose}>
          ×
        </button>
      </div>
      <SettingsTabsBar tabs={tabs}
                       activeTab={tab}
                       onPick={pickTab} />
      <div ref={bodyRef}
           className="canvas-view__settings-body"
           data-settings-tab={tab}>
        <NodeSettings session={session}
                      state={state} />
      </div>
      <div className={`canvas-view__settings-grip canvas-view__settings-grip--${corner.vertical}-${corner.horizontal}`}
           data-test-id="canvas-settings-grip"
           data-tooltip={'Drag to resize the settings — the size is remembered\u00A0· double-click for the default'}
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
