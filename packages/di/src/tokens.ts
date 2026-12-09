import { DiInvalidTokenNameError } from './errors';

const SCOPED_TOKEN_RE = /^(@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*)\/([a-zA-Z0-9][a-zA-Z0-9._-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]*)*)$/;
const UNSCOPED_TOKEN_RE = /^([a-z0-9][a-z0-9._-]*)\/([a-zA-Z0-9][a-zA-Z0-9._-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]*)*)$/;

export interface IParsedDiTokenName {
  readonly packageName: string;
  readonly tokenPath: string;
}

/** Parses and validates a package-scoped DI token name (`<packageName>/<tokenPath>`). */
export function parseDiTokenName(tokenName: string): IParsedDiTokenName | null {
  if (typeof tokenName !== 'string' || tokenName.length === 0) {
    return null;
  }

  const match = tokenName.startsWith('@')
    ? SCOPED_TOKEN_RE.exec(tokenName)
    : UNSCOPED_TOKEN_RE.exec(tokenName);

  if (!match) {
    return null;
  }

  const packageName = match[1];
  const tokenPath = match[2];

  if (packageName.includes('..') || tokenPath.split('/').some((seg) => seg === '.' || seg === '..')) {
    return null;
  }

  return { packageName, tokenPath };
}

function assertValidDiTokenName(tokenName: string): IParsedDiTokenName {
  const parsed = parseDiTokenName(tokenName);

  if (!parsed) {
    throw new DiInvalidTokenNameError(tokenName);
  }

  return parsed;
}

/** Typed token representing a single winning implementation along the scope chain. */
export class SingleDiToken<T> {
  readonly packageName: string;

  readonly tokenPath: string;

  get tokenType(): T {
    return undefined!;
  }

  get tokenName(): string {
    return this.singleTokenName;
  }

  constructor(
    readonly singleTokenName: string,
  ) {
    const parsed = assertValidDiTokenName(singleTokenName);

    this.packageName = parsed.packageName;
    this.tokenPath = parsed.tokenPath;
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

/** Typed token collecting all matching implementations across visible scopes. */
export class MultiDiToken<T> {
  readonly packageName: string;

  readonly tokenPath: string;

  get tokenType(): T[] {
    return undefined!;
  }

  get tokenName(): string {
    return this.multiTokenName;
  }

  constructor(
    readonly multiTokenName: string,
  ) {
    const parsed = assertValidDiTokenName(multiTokenName);

    this.packageName = parsed.packageName;
    this.tokenPath = parsed.tokenPath;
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
