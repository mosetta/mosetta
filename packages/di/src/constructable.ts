// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type TConstructable<T = unknown> = new (...args: any[]) => T;

/** @deprecated Use TConstructable instead. */
export type { TConstructable as Constructable };

export interface IWithConstructor<T = unknown> {
  constructor: TConstructable<T>;
}
