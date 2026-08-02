// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Constructable<T = unknown> = new (...args: any[]) => T;

export interface IWithConstructor<T = unknown> {
  constructor: Constructable<T>;
}
