import { Constructable } from './constructable';
import { Scope } from './scope';
import { MultiDiToken, SingleDiToken } from './tokens';

export function asTokenable(target: Constructable<unknown>) {
  return target as unknown as {
    __singleTokens?: Set<string>,
    __multiTokens?: Set<string>,
  };
}

export function asScopable(target: Constructable<unknown>) {
  return target as unknown as {
    __scope: Constructable<Scope> | undefined,
  };
}

export function asDependable(target: Constructable<unknown>) {
  return target as unknown as {
    __constructorDeps: (SingleDiToken<unknown> | MultiDiToken<unknown> | undefined)[] | undefined;
  };
}

export function setDependency(
  target: Constructable<unknown>,
  index: number | undefined,
  token: SingleDiToken<unknown> | MultiDiToken<unknown>,
) {
  const dependable = asDependable(target);

  dependable.__constructorDeps ??= [];

  if (typeof index === 'number') {
    dependable.__constructorDeps[index] = token;
  }
}
