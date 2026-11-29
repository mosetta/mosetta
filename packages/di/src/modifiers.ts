import { TConstructable } from './constructable';
import { Scope } from './scope';
import { MultiDiToken, SingleDiToken } from './tokens';

export interface ITokenable {
  __singleTokens?: Set<string>;
  __multiTokens?: Set<string>;
}

export interface IScopable {
  __scope: TConstructable<Scope> | undefined;
}

export interface IDependable {
  __constructorDeps: (SingleDiToken<unknown> | MultiDiToken<unknown> | undefined)[] | undefined;
}

export function asTokenable(target: TConstructable<unknown>): ITokenable {
  return target as unknown as ITokenable;
}

export function asScopable(target: TConstructable<unknown>): IScopable {
  return target as unknown as IScopable;
}

export function asDependable(target: TConstructable<unknown>): IDependable {
  return target as unknown as IDependable;
}

export function setDependency(
  target: TConstructable<unknown>,
  index: number | undefined,
  token: SingleDiToken<unknown> | MultiDiToken<unknown>,
): void {
  const dependable = asDependable(target);

  dependable.__constructorDeps ??= [];

  if (typeof index === 'number') {
    dependable.__constructorDeps[index] = token;
  }
}
