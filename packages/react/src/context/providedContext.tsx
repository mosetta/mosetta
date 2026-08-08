// THE context wrapper — the one implementation of the Provide/use pair. The binding keeps
// exactly TWO contexts (the DI container and the node pointer); anything that ever needs another
// goes through this factory, so every context has a NAME and a hard edge: reading it outside a
// provider is a named error at the read site, never an `undefined` that crashes three calls
// later. No more hand-rolled createContext pairs, each fragile in its own way.
import { createContext, ReactNode, useContext, useMemo } from 'react';

interface IBox<T> {
  readonly value: T;
}

export interface IProvidedContext<T> {
  Provide(props: { value: T; children?: ReactNode }): ReactNode;
  use(): T;
}

export function providedContext<T>(name: string): IProvidedContext<T> {
  // the BOX keeps `undefined` and `null` legal values — only a missing provider reads as null
  const context = createContext<IBox<T> | null>(null);
  context.displayName = name;

  function Provide({ value, children }: { value: T; children?: ReactNode }) {
    const box = useMemo<IBox<T>>(() => ({ value }), [value]);
    return <context.Provider value={box}>{children}</context.Provider>;
  }

  function use(): T {
    const box = useContext(context);
    if (box === null) {
      throw new Error(`context "${name}" is not provided here — the tree above is missing its Provide`);
    }
    return box.value;
  }

  return { Provide, use };
}
