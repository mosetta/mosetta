import { Constructable } from './constructable';
import { DiParamNotDefinedError } from './errors';
import { asScopable, asTokenable, setDependency } from './modifiers';
import { GlobalScope, Scope } from './scope';
import { MultiDiToken, SingleDiToken } from './tokens';

export function DiService<T = unknown>(token: SingleDiToken<T>) {
  if (!token) {
    throw new DiParamNotDefinedError('DiService', 'token');
  }

  return function (target: Constructable<T>) {
    const tokenable = asTokenable(target);

    if (!tokenable.__singleTokens) {
      tokenable.__singleTokens = new Set();
    }

    tokenable.__singleTokens.add(token.singleTokenName);

    asScopable(target).__scope ??= GlobalScope;
  };
}

export function DiScope<T = unknown>(scope: Constructable<Scope>) {
  if (!scope) {
    throw new DiParamNotDefinedError('DiScope', 'scope');
  }

  return function (target: Constructable<T>) {
    asScopable(target).__scope = scope;
  };
}

export function DiInject<Injected>(
  token: SingleDiToken<Injected>,
): (
  object: Constructable<unknown>,
  propertyName: string | undefined,
  index: number,
) => void {
  if (!token) {
    throw new DiParamNotDefinedError('DiInject', 'token');
  }

  return function DiInjectImplementation(
    object: Constructable<unknown>,
    _propertyName: string | undefined,
    index: number,
  ) {
    setDependency(object, index, token);
  };
}

export function DiMultiInject<T>(token: MultiDiToken<T>): (
  object: Constructable<unknown>,
  propertyName: string | undefined,
  index: number,
) => void {
  if (!token) {
    throw new DiParamNotDefinedError('DiMultiInject', 'token');
  }

  return function DiMultiInjectImplementation(
    object: Constructable<unknown>,
    _propertyName?: string,
    index?: number,
  ) {
    setDependency(object, index, token);
  };
}

export function DiMultiService<T = unknown>(token: MultiDiToken<T>) {
  if (!token) {
    throw new DiParamNotDefinedError('DiMultiService', 'token');
  }

  return function (target: Constructable<T>) {
    const tokenable = asTokenable(target);

    if (!tokenable.__multiTokens) {
      tokenable.__multiTokens = new Set();
    }

    tokenable.__multiTokens.add(token.multiTokenName);
    asScopable(target).__scope ??= GlobalScope;
  };
}
