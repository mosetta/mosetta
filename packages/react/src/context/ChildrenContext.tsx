import { createContext, ReactNode, useContext } from 'react';
import { IWithChildren } from '../commonModels';

export interface IProvidedChild {
  readonly slot: string;
  readonly child: ReactNode;
}

export interface IWithProvidedChildren {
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
}

const ChildrenContext = createContext<IProvidedChild[]>(undefined!);

export function ProvideChildren({
  children,
  providedChildren,
}: IWithChildren & IWithProvidedChildren) {
  return (
    <ChildrenContext.Provider value={providedChildren}>
      {children}
    </ChildrenContext.Provider>
  );
}

/**
 * The children placed into this slot. Whatever the document holds is rendered as is: `max` and
 * `min` are a declaration for the editor, never a filter — content is never silently dropped
 * because the code changed its mind about capacity.
 */
export function useChildren(place: IChildrenSlot): ReactNode[] {
  const slot = place.slot ?? DEFAULT_SLOT;
  return useContext(ChildrenContext)
    .filter(c => c.slot === slot)
    .map(c => c.child);
}
