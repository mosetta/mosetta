export class SingleDiToken<T> {
  get tokenType(): T {
    return undefined!;
  }

  constructor(
    readonly singleTokenName: string,
  ) {
  }

  static isSingleToken<T>(token: unknown): token is SingleDiToken<T> {
    return !!token
      && typeof token === 'object'
      && Object.hasOwn(token, 'singleTokenName');
  }

  isMe(possibleToken: unknown): possibleToken is SingleDiToken<T> {
    return SingleDiToken.isSingleToken(possibleToken) && possibleToken.singleTokenName === this.singleTokenName;
  }

  toString() {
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
    return !!token
      && typeof token === 'object'
      && Object.hasOwn(token, 'multiTokenName');
  }

  isMe(possibleToken: unknown): possibleToken is MultiDiToken<T> {
    return MultiDiToken.isMultiToken(possibleToken) && possibleToken.multiTokenName === this.multiTokenName;
  }

  toString() {
    return `MultiDiToken(${this.multiTokenName})`;
  }
}


export type AnyDiToken<T = unknown> = SingleDiToken<T> | MultiDiToken<T>;
