// THE context wrapper — the one implementation of the Provide/use pair. The binding keeps
// exactly TWO contexts (the DI container and the node pointer); anything that ever needs another
// goes through this class, so every context has a NAME and a hard edge: reading it outside a
// provider is a named error at the read site, never an `undefined` that crashes three calls
// later. No more hand-rolled createContext pairs, each fragile in its own way.
import { createContext, ReactNode, useContext, useMemo } from 'react';
import type { FC } from 'react';
import { ReactBindingError } from '../errors';

interface IBox<T> {
  readonly value: T;
}

export class ProvidedContext<T> {
  /** the provider component; carries the context's name as its displayName (devtools show it) */
  readonly Provide: FC<{ value: T; children?: ReactNode }>;

  /** the reader; throws a NAMED error when no provider is above */
  readonly use: () => T;

  /** the tolerant reader — null when no provider is above, for contexts with a sane fallback */
  readonly useOptional: () => T | null;

  constructor(name: string) {
    // the BOX keeps `undefined` and `null` legal values — only a missing provider reads as null
    const context = createContext<IBox<T> | null>(null);
    context.displayName = name;

    function Provide({ value, children }: { value: T; children?: ReactNode }) {
      const box = useMemo<IBox<T>>(() => ({ value }), [value]);
      return <context.Provider value={box}>{children}</context.Provider>;
    }

    // synthetic on purpose (one Provide per instance), so the name is stated explicitly —
    // the convention for every component a factory builds
    Provide.displayName = `${name}.Context`;

    function use(): T {
      const box = useContext(context);
      if (box === null) {
        throw new ReactBindingError({
          appErrorType: 'REACT_CONTEXT_MISSING',
          message: `context "${name}" is not provided here — the tree above is missing its Provide`,
          details: { contextName: name },
        });
      }
      return box.value;
    }

    function useOptional(): T | null {
      const box = useContext(context);
      return box === null ? null : box.value;
    }

    this.Provide = Provide;
    this.use = use;
    this.useOptional = useOptional;
  }
}
