// Inspector overlay layer drawn over the Canvas preview iframe.
import type { ReactElement, RefObject } from 'react';
import type { EditingSession, IBlueprintNodeDoc, IEditingState, IInsertionPoint, IPageDoc } from '@mosetta/content';
import { isPartId } from '../content/prefabParts';
import type { INodeBox, ISlotBox } from '../previewBridge/previewBridgeCommon';
import type { IRect } from './popoverPlacement';
import { CanvasOverlayModel, SIDE_TAB_MAX_HEIGHT } from './canvasOverlayModel';
import type { IAddPoint, IGhost } from './canvasOverlayModel';
import { GhostTab, LandingFrame, Outline, SlotArea, TargetFrame } from './canvasInspectorBox';
import { TelemetryAlertBadge } from '../telemetryWorkspace/activeTelemetryAlerts';

export interface ICanvasInspectorOverlayProps {
  readonly doc: IPageDoc;
  readonly state: IEditingState;
  readonly session: EditingSession;
  readonly connected: boolean;
  /** the boxes were measured for another viewport preset: nothing is drawn until they are this frame's */
  readonly stale: boolean;
  readonly inspecting: boolean;
  readonly boxes: readonly INodeBox[];
  readonly slots: readonly ISlotBox[];
  readonly byId: ReadonlyMap<string, INodeBox>;
  readonly overlayRef: RefObject<HTMLDivElement | null>;
  readonly stageSize: { readonly width: number; readonly height: number };
  readonly marked: IAddPoint | null;
  readonly markedRect: IRect | null;
  readonly landingBox: INodeBox | undefined;
  readonly restingSlots: readonly { readonly slot: ISlotBox; readonly area: NonNullable<ISlotBox['area']> }[];
  readonly hoveredBox: INodeBox | undefined;
  readonly hoverCtrl: boolean;
  readonly pickedBoxes: readonly INodeBox[];
  readonly selectedBox: INodeBox | undefined;
  readonly selectedNode: IBlueprintNodeDoc | null;
  readonly settingsShown: boolean;
  readonly showSettings: boolean;
  readonly settingsLoading: boolean;
  readonly gluedGhost: IGhost | undefined;
  readonly ghostOnSeam: IGhost | undefined;
  readonly freeGhosts: readonly IGhost[];
  readonly onToggleSettings: () => void;
  readonly onPickPlace: (at: IInsertionPoint) => void;
  readonly onHoverAdd: (point: IAddPoint | null) => void;
}

function SelectedSlotFrame({ state, slots, byId }: {
  readonly state: IEditingState;
  readonly slots: readonly ISlotBox[];
  readonly byId: ReadonlyMap<string, INodeBox>;
}): ReactElement | null {
  const sel = state.selectedSlot;
  const declared = sel ? slots.find((s) => s.ownerId === sel.parentId && s.slot === sel.slot) : undefined;
  if (!sel || !declared) return null;
  return (
    <TargetFrame rect={CanvasOverlayModel.drawableArea(declared)}
                 area={`${sel.parentId}:${sel.slot}`}
                 label={CanvasOverlayModel.slotLabel(CanvasOverlayModel.nameOf(sel.parentId, byId), sel.slot)} />
  );
}

function SelectedBoxOutline({ props }: { readonly props: ICanvasInspectorOverlayProps }): ReactElement | null {
  const { doc, state, session, stageSize, pickedBoxes, selectedBox, selectedNode, settingsShown, showSettings, settingsLoading, gluedGhost, ghostOnSeam, onToggleSettings, onPickPlace, onHoverAdd } = props;
  if (!selectedBox) return null;
  const showGluedGhost = gluedGhost && gluedGhost.place !== 'free' && !ghostOnSeam && pickedBoxes.length === 0;
  const canOpenSettings = selectedBox.id !== doc.id && selectedNode !== null;
  const canRemove = selectedBox.id !== doc.id && state.revision == null && !isPartId(selectedBox.id);
  return (
    <Outline box={selectedBox}
             kind="select"
             size
             within={stageSize}
             label={CanvasOverlayModel.shortName(selectedBox.reference)}
             accessory={state.kind === 'pages' ? (
               <TelemetryAlertBadge target={{ nodeId: selectedBox.id, page: state.pageName, pattern: doc.pattern }}
                                    testId="inspector-telemetry-alert-badge" />
             ) : undefined}
             onSettings={canOpenSettings ? onToggleSettings : undefined}
             settingsOpen={settingsShown}
             settingsLoading={showSettings && settingsLoading}
             ghost={showGluedGhost ? {
               place: gluedGhost.place,
               node: (
                 <GhostTab ghost={gluedGhost}
                           height={Math.min(selectedBox.height, SIDE_TAB_MAX_HEIGHT)}
                           onPick={onPickPlace}
                           onHover={onHoverAdd} />
               ),
             } : undefined}
             onRemove={canRemove ? () => session.removeNode(selectedBox.id) : undefined} />
  );
}

function RestingOverlayLayer({ props }: { readonly props: ICanvasInspectorOverlayProps }): ReactElement {
  const { doc, state, slots, byId, restingSlots, hoveredBox, hoverCtrl, pickedBoxes, freeGhosts, onPickPlace, onHoverAdd } = props;
  const startsRegion = (id: string): boolean => {
    const parent = CanvasOverlayModel.parentOfNode(doc, id);
    return !parent || !state.multiSelectedIds.includes(parent.id);
  };
  return (
    <>
      {restingSlots.map(({ slot, area }) => (
        <SlotArea key={`area:${slot.ownerId}:${slot.slot}`}
                  slot={slot}
                  area={area} />
      ))}
      <SelectedSlotFrame state={state}
                         slots={slots}
                         byId={byId} />
      {hoveredBox && (
        <Outline box={hoveredBox}
                 kind={hoverCtrl ? 'hover-pick' : 'hover'} />
      )}
      {pickedBoxes.map((box) => (
        <Outline key={`pick:${box.id}`}
                 box={box}
                 kind={startsRegion(box.id) ? 'pick' : 'pick-covered'} />
      ))}
      <SelectedBoxOutline props={props} />
      {pickedBoxes.length === 0 && freeGhosts.map((ghost) => (
        <GhostTab key={ghost.point.key}
                  ghost={ghost}
                  onPick={onPickPlace}
                  onHover={onHoverAdd} />
      ))}
    </>
  );
}

export function CanvasInspectorOverlay(props: ICanvasInspectorOverlayProps): ReactElement {
  const { state, connected, stale, inspecting, boxes, slots, byId, overlayRef, marked, markedRect, landingBox } = props;
  const point = state.insertionPoint;
  const showContainerTarget = inspecting && marked && marked.target.of === 'container';

  return (
    <div className="canvas-view__overlay"
         data-test-id="inspector"
         data-overlay-connected={connected || undefined}
         data-overlay-stale={stale || undefined}
         data-overlay-boxes={boxes.length}
         data-overlay-slots={slots.length}>
      <div className="canvas-view__layer"
           ref={overlayRef}>
        {showContainerTarget ? (
          <TargetFrame rect={markedRect}
                       area={`${marked.at.parentId}:${marked.at.slot}`}
                       label={CanvasOverlayModel.slotLabel(CanvasOverlayModel.nameOf(marked.at.parentId, byId), marked.at.slot)} />
        ) : null}
        {inspecting && point && landingBox ? <LandingFrame box={landingBox} /> : null}
        {inspecting && !point ? <RestingOverlayLayer props={props} /> : null}
      </div>
    </div>
  );
}
