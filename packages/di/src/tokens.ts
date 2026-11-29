export class SingleDiToken<T> {
  get tokenType(): T {
    return undefined!;
  }

  constructor(
    readonly singleTokenName: string,
  ) {
  }

  static isSingleToken<T>(token: unknown): token is SingleDiToken<T> {
    return token !== null
      && typeof token === 'object'
      && Object.hasOwn(token, 'singleTokenName');
  }

  isMe(possibleToken: unknown): possibleToken is SingleDiToken<T> {
    return SingleDiToken.isSingleToken(possibleToken) && possibleToken.singleTokenName === this.singleTokenName;
  }

  toString(): string {
    return `SingleDiToken(${this.singleTokenName})`;
  }
}

export class MultiDiToken<T> {
  get tokenType(): T[] {
    return undefined!;
  }

  constructor(
    readonly multiTokenName: string,
  ) {
  }

  static isMultiToken<T>(token: unknown): token is MultiDiToken<T> {
    return token !== null
      && typeof token === 'object'
      && Object.hasOwn(token, 'multiTokenName');
  }

  isMe(possibleToken: unknown): possibleToken is MultiDiToken<T> {
    return MultiDiToken.isMultiToken(possibleToken) && possibleToken.multiTokenName === this.multiTokenName;
  }

  toString(): string {
    return `MultiDiToken(${this.multiTokenName})`;
  }
}

export type TAnyDiToken<T = unknown> = SingleDiToken<T> | MultiDiToken<T>;

/** @deprecated Use TAnyDiToken instead. */
export type { TAnyDiToken as AnyDiToken };
