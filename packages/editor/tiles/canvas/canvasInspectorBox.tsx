// Inspector overlay primitives: selection/pick/hover outlines, slot frames, ghosts, and landing box.
import { useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactElement, ReactNode, RefObject } from 'react';
import type { IInsertionPoint } from '@mosetta/content';
import type { INodeBox, ISlotBox } from '../previewBridge/previewBridgeCommon';
import type { IRect } from './popoverPlacement';
import type { IAddPoint, IGhost } from './canvasOverlayModel';

const NAME_TAG_GAP = 8;

const SETTINGS_ICON = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M2.5 4.5h6M11.5 4.5h2M2.5 11.5h2M7.5 11.5h6"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round" />
    <circle cx="10"
            cy="4.5"
            r="1.6"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4" />
    <circle cx="6"
            cy="11.5"
            r="1.6"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4" />
  </svg>
);

const REMOVE_ICON = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M3.4 4.6h9.2M6.4 4.6V3.2h3.2v1.4M4.9 4.6l.6 8.2h5l.6-8.2"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4" />
  </svg>
);

export interface IOutlineProps {
  readonly accessory?: ReactNode;
  readonly box: INodeBox;
  readonly kind: 'hover' | 'select' | 'hover-pick' | 'pick' | 'pick-covered';
  readonly label?: string;
  readonly size?: boolean;
  readonly onSettings?: () => void;
  readonly settingsOpen?: boolean;
  readonly settingsLoading?: boolean;
  readonly onRemove?: () => void;
  readonly within?: { readonly width: number };
  readonly ghost?: { readonly place: 'top' | 'bottom' | 'left' | 'right'; readonly node: ReactNode };
}

function OutlineCornerChip({ box, label, nameInChip, chipNameRef, cornerRef, cornerStyle, ghostTop, accessory, onSettings, settingsOpen, settingsLoading, onRemove }: {
  readonly box: INodeBox;
  readonly label?: string;
  readonly nameInChip: boolean;
  readonly chipNameRef: RefObject<HTMLSpanElement | null>;
  readonly cornerRef: RefObject<HTMLDivElement | null>;
  readonly cornerStyle: CSSProperties | undefined;
  readonly ghostTop: ReactNode;
  readonly accessory?: ReactNode;
  readonly onSettings?: () => void;
  readonly settingsOpen?: boolean;
  readonly settingsLoading?: boolean;
  readonly onRemove?: () => void;
}): ReactElement {
  const settingsTooltip = settingsLoading
    ? 'Loading the block’s settings…'
    : settingsOpen ? 'Hide the block’s settings' : 'The block’s settings';
  return (
    <div ref={cornerRef}
         className="canvas-view__corner"
         data-outline-corner={box.id}
         style={cornerStyle}>
      {nameInChip ? (
        <span ref={chipNameRef}
              className="canvas-view__tag canvas-view__tag--name"
              data-test-id="inspector-name-tip">{label}</span>
      ) : null}
      {ghostTop}
      {accessory}
      {onSettings ? (
        <button type="button"
                className={`canvas-view__tag-action canvas-view__tag-action--settings${settingsOpen ? ' canvas-view__tag-action--on' : ''}${settingsLoading ? ' canvas-view__tag-action--loading' : ''}`}
                data-test-id="inspector-settings-button"
                data-action="node-settings"
                data-loading={settingsLoading || undefined}
                data-tooltip={settingsTooltip}
                aria-label={settingsOpen ? 'Hide the block’s settings' : 'The block’s settings'}
                aria-pressed={settingsOpen ?? false}
                onClick={onSettings}>
          {SETTINGS_ICON}
        </button>
      ) : null}
      <span className="canvas-view__tag canvas-view__tag--size"
            data-test-id="inspector-size-tip"
            data-outline-size>{Math.round(box.width)}×{Math.round(box.height)}</span>
      {onRemove ? (
        <button type="button"
                className="canvas-view__tag-action"
                data-test-id="inspector-remove-button"
                data-action="remove-node"
                data-tooltip="Delete this block"
                aria-label="Delete this block"
                onClick={onRemove}>
          {REMOVE_ICON}
        </button>
      ) : null}
    </div>
  );
}

function computeOutlineCornerLayout(options: {
  readonly box: INodeBox;
  readonly label?: string;
  readonly size?: boolean;
  readonly within?: { readonly width: number };
  readonly cornerWidth: number;
  readonly nameWidth: number;
}): { pastLeft: number; nameInChip: boolean; cornerStyle: CSSProperties | undefined } {
  const { box, label, size, within, cornerWidth, nameWidth } = options;
  const pastRight = within ? Math.max(0, box.x + box.width - within.width) : 0;
  const pastLeft = Math.max(0, -box.x);
  const nameInChip = Boolean(label && size) && nameWidth > 0 && cornerWidth + nameWidth + NAME_TAG_GAP > box.width - pastLeft - pastRight;
  const chipWidth = cornerWidth + (nameInChip ? nameWidth : 0);
  const cornerFromLeft = chipWidth > box.width && box.x + box.width - pastRight - chipWidth < 0;
  const cornerStyle: CSSProperties | undefined = cornerFromLeft
    ? { left: `${pastLeft}px`, right: 'auto' }
    : pastRight ? { right: `${pastRight}px` } : undefined;
  return { pastLeft, nameInChip, cornerStyle };
}

function OutlineEdgeGhost({ ghost, cornerStyle }: {
  readonly ghost: IOutlineProps['ghost'];
  readonly cornerStyle: CSSProperties | undefined;
}): ReactElement | null {
  if (!ghost || ghost.place === 'top') return null;
  if (ghost.place === 'bottom') {
    return (
      <div className="canvas-view__corner canvas-view__corner--bottom"
           style={cornerStyle}>{ghost.node}</div>
    );
  }
  return <div className={`canvas-view__edge canvas-view__edge--${ghost.place}`}>{ghost.node}</div>;
}

export function Outline(props: IOutlineProps): ReactElement {
  const { box, kind, label, size, onSettings, settingsOpen, settingsLoading, onRemove, within, ghost, accessory } = props;
  const cornerRef = useRef<HTMLDivElement>(null);
  const nameRef = useRef<HTMLSpanElement>(null);
  const chipNameRef = useRef<HTMLSpanElement>(null);
  const [cornerWidth, setCornerWidth] = useState(0);
  const [nameWidth, setNameWidth] = useState(0);

  useLayoutEffect(() => {
    const chipName = chipNameRef.current?.getBoundingClientRect().width ?? 0;
    const width = (cornerRef.current?.getBoundingClientRect().width ?? 0) - chipName;
    const name = chipName || (nameRef.current?.getBoundingClientRect().width ?? 0);
    setCornerWidth((prev) => (Math.abs(prev - width) < 1 ? prev : width));
    setNameWidth((prev) => (Math.abs(prev - name) < 1 ? prev : name));
  });

  const { pastLeft, nameInChip, cornerStyle } = computeOutlineCornerLayout({
    box, label, size, within, cornerWidth, nameWidth,
  });

  return (
    <div className={`canvas-view__outline canvas-view__outline--${kind}`}
         data-test-id={`inspector-${kind === 'pick-covered' ? 'pick' : kind}-box`}
         data-outline={kind}
         data-outline-node={box.id}
         style={{ transform: `translate(${box.x}px, ${box.y}px)`, width: `${box.width}px`, height: `${box.height}px` }}>
      {label && !nameInChip ? (
        <span ref={nameRef}
              className="canvas-view__tag"
              data-test-id="inspector-name-tip"
              style={pastLeft ? { left: `${pastLeft - 2}px` } : undefined}>{label}</span>
      ) : null}
      {size ? (
        <OutlineCornerChip box={box}
                           label={label}
                           nameInChip={nameInChip}
                           chipNameRef={chipNameRef}
                           cornerRef={cornerRef}
                           cornerStyle={cornerStyle}
                           ghostTop={ghost?.place === 'top' ? ghost.node : null}
                           accessory={accessory}
                           onSettings={onSettings}
                           settingsOpen={settingsOpen}
                           settingsLoading={settingsLoading}
                           onRemove={onRemove} />
      ) : null}
      <OutlineEdgeGhost ghost={ghost}
                        cornerStyle={cornerStyle} />
    </div>
  );
}

export function SlotArea({ slot, area }: { readonly slot: ISlotBox; readonly area: NonNullable<ISlotBox['area']> }): ReactElement {
  return (
    <div className="canvas-view__slot-area canvas-view__slot-area--resting"
         data-slot-area={`${slot.ownerId}:${slot.slot}`}
         style={{
           transform: `translate(${area.x}px, ${area.y}px)`,
           width: `${area.width}px`,
           height: `${area.height}px`,
         }} />
  );
}

export function TargetFrame({ rect, label, area }: { readonly rect: IRect | null; readonly label: string; readonly area: string }): ReactElement {
  const style = rect
    ? { transform: `translate(${rect.x}px, ${rect.y}px)`, width: `${rect.width}px`, height: `${rect.height}px` }
    : { inset: 0 };
  return (
    <div className="canvas-view__slot-area canvas-view__slot-area--target"
         data-test-id="inspector-child-box"
         data-slot-area={area}
         data-slot-target
         style={style}>
      <span className="canvas-view__tag canvas-view__tag--slot">{label}</span>
      {rect ? (
        <span className="canvas-view__tag canvas-view__tag--slot canvas-view__tag--size"
              data-slot-size>{Math.round(rect.width)}×{Math.round(rect.height)}</span>
      ) : null}
    </div>
  );
}

export function GhostTab({ ghost, height, onPick, onHover }: {
  readonly ghost: IGhost;
  readonly height?: number;
  readonly onPick: (at: IInsertionPoint) => void;
  readonly onHover: (point: IAddPoint | null) => void;
}): ReactElement {
  const { point, place, at, words } = ghost;
  const narrow = place === 'left' || place === 'right';
  const style = place === 'free' && at
    ? { transform: `translate(${at.x}px, ${at.y}px)` }
    : narrow && height !== undefined ? { height: `${height}px` } : undefined;
  return (
    <button type="button"
            className={`canvas-view__ghost canvas-view__ghost--${place}`}
            data-test-id={point.testId}
            data-add-point={point.key}
            data-add-side={ghost.side}
            data-add-place={place}
            data-tooltip={narrow ? words : undefined}
            aria-label={point.title}
            style={style}
            onPointerEnter={() => onHover(point)}
            onPointerLeave={() => onHover(null)}
            onClick={() => onPick(point.at)}>
      <span className="canvas-view__ghost-plus"
            aria-hidden="true">+</span>
      {narrow ? null : <span className="canvas-view__ghost-words">{words}</span>}
    </button>
  );
}

export function LandingFrame({ box }: { readonly box: INodeBox }): ReactElement {
  return (
    <div className="canvas-view__landing"
         data-test-id="inspector-landing-box"
         style={{ transform: `translate(${box.x}px, ${box.y}px)`, width: `${box.width}px`, height: `${box.height}px` }}>
      <span className="canvas-view__tag canvas-view__tag--landing">the new block lands here</span>
    </div>
  );
}
