import { createContext, ReactNode, useContext, useSyncExternalStore } from 'react';
import { IWithChildren } from '../commonModels';
import { previewSlots, slotKey, SlotMarker } from './previewSlots';

export interface IProvidedChild {
  readonly slot: string;
  readonly child: ReactNode;
}

export interface IWithProvidedChildren {
  /** the tree node these children belong to — the owner of every slot rendered under it */
  readonly ownerId: string;
  readonly providedChildren: IProvidedChild[];
}

export const DEFAULT_SLOT = 'default';

/**
 * A place for children, as the module DECLARES it.
 *
 * Slots are not declared anywhere else on purpose: a slot exists exactly when the module renders
 * it, and not a moment earlier — that is what lets the editor offer an insertion point only where
 * one truly is. Capacity, though, the editor cannot observe: whether a place takes one child or
 * any number is knowledge only the module's author has. Hence the argument is REQUIRED.
 */
export interface IChildrenSlot {
  /** slot name; omitted → the default slot */
  readonly slot?: string;
  /**
   * How many children this place accepts — a number, or 'many' when unbounded. The editor offers
   * an insertion point while there is room. Spelled 'many' rather than Infinity because the value
   * travels to the editor as JSON, where Infinity does not survive.
   */
  readonly max: number | 'many';
  /** how many the module needs to look right; below it publishing warns. Default 0. */
  readonly min?: number;
  /**
   * How tall the editor's insertion marker should be here, in pixels. A hint, not a rule: it only
   * affects what the EDITOR sees (markers exist under preview alone), and it is worth setting when
   * the default block of a few pixels looks wrong in this particular place.
   */
  readonly markerHeight?: number;
}

interface IChildrenScope {
  readonly ownerId: string;
  readonly children: IProvidedChild[];
}

const ChildrenContext = createContext<IChildrenScope>(undefined!);

export function ProvideChildren({
  children,
  providedChildren,
  ownerId,
}: IWithChildren & IWithProvidedChildren) {
  return (
    <ChildrenContext.Provider value={{ ownerId, children: providedChildren }}>
      {children}
    </ChildrenContext.Provider>
  );
}

/**
 * The children placed into this slot. Whatever the document holds is rendered as is: `max` and
 * `min` are a declaration for the editor, never a filter — content is never silently dropped
 * because the code changed its mind about capacity.
 *
 * Under an armed preview the returned list ends with an invisible MARKER, which is how the editor
 * learns that this slot is being rendered at all (previewSlots). Everywhere else the list holds
 * the children and nothing more.
 */
export function useChildren(place: IChildrenSlot): ReactNode[] {
  const slot = place.slot ?? DEFAULT_SLOT;
  const scope = useContext(ChildrenContext);
  const armed = useSyncExternalStore(previewSlots.subscribeArmed, previewSlots.isArmed, previewSlots.neverArmed);
  const children = scope.children.filter(c => c.slot === slot).map(c => c.child);
  if (!armed) return children;
  return [
    ...children,
    <SlotMarker key={`__slot__${slotKey(scope.ownerId, slot)}`}
                ownerId={scope.ownerId}
                slot={slot}
                max={place.max}
                min={place.min ?? 0}
                filled={children.length}
                height={place.markerHeight} />,
  ];
}
