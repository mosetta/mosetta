// Layer 2 DI scope identity invariant:
// - `inScopeOf()` compares cached prototype-chain `scopeName` sets rather than `instanceof` so
//   scope matching remains safe across realms, V8 isolates, and separately bundled copies of `@mosetta/di`.
// - `scopeId` appends only one UUID segment to `parentScope.scopeId`, keeping length strictly O(D).
import type { TConstructable } from './constructable';
import { DiInvalidScopeError, DiScopePrototypeError } from './errors';

type TScopeNameGetter = (() => string) | undefined;

interface IScopeMeta {
  readonly scopeName: string;
  readonly fullScopeName: string;
  readonly ancestorNames: ReadonlySet<string>;
}

const SCOPE_SEPARATOR = '->';
const SCOPE_ID_SEPARATOR = '/';
const scopeMetaCache = new WeakMap<object, IScopeMeta>();

function getScopeNameGetter(prototype: unknown): TScopeNameGetter {
  if (!prototype || typeof prototype !== 'object') {
    return undefined;
  }

  return Object.getOwnPropertyDescriptor(prototype, 'scopeName')?.get;
}

function getConstructorOfPrototype(prototype: unknown): Function {
  if (!prototype || typeof prototype !== 'object' || !('constructor' in prototype)) {
    throw new DiScopePrototypeError(prototype);
  }

  return prototype.constructor;
}

function computeScopeMeta(prototype: object): IScopeMeta {
  const cached = scopeMetaCache.get(prototype);

  if (cached) {
    return cached;
  }

  const ownGetter = getScopeNameGetter(prototype);

  if (!ownGetter) {
    throw new DiInvalidScopeError(getConstructorOfPrototype(prototype));
  }

  const ownName = ownGetter.call({});
  const segments: string[] = [ownName];
  const ancestorNames = new Set<string>([ownName]);

  let proto: unknown = Object.getPrototypeOf(prototype);

  while (proto && typeof proto === 'object') {
    const parentGetter = getScopeNameGetter(proto);

    if (!parentGetter) {
      break;
    }

    const parentName = parentGetter.call({});
    segments.push(parentName);
    ancestorNames.add(parentName);
    proto = Object.getPrototypeOf(proto);
  }

  segments.reverse();
  const meta: IScopeMeta = {
    scopeName: ownName,
    fullScopeName: segments.join(SCOPE_SEPARATOR),
    ancestorNames,
  };

  scopeMetaCache.set(prototype, meta);

  return meta;
}

/**
 * Base class for hierarchical DI scopes.
 * Scope class inheritance controls service visibility (`inScopeOf`), while scope instance parent
 * links form the runtime resolution and disposal tree.
 */
export abstract class Scope {
  static getScopeNameOf(scopeType: TConstructable<Scope>): string {
    return computeScopeMeta(scopeType.prototype as object).scopeName;
  }

  static getFullScopeNameOf(scopeType: TConstructable<Scope>): string {
    return computeScopeMeta(scopeType.prototype as object).fullScopeName;
  }

  static isScopeTypeInScopeOf(
    scopeType: TConstructable<Scope>,
    possibleParent: TConstructable<Scope>,
  ): boolean {
    const childMeta = computeScopeMeta(scopeType.prototype as object);
    const parentName = Scope.getScopeNameOf(possibleParent);

    return childMeta.ancestorNames.has(parentName);
  }

  readonly scopeId: string;

  readonly fullScopeName: string;

  private readonly scopeMeta: IScopeMeta;

  constructor(
    readonly parentScope?: Scope,
  ) {
    const prototype = Object.getPrototypeOf(this) as unknown;

    if (!prototype || typeof prototype !== 'object') {
      throw new DiScopePrototypeError(prototype);
    }

    const meta = computeScopeMeta(prototype);
    this.scopeMeta = meta;
    this.fullScopeName = meta.fullScopeName;

    const ownSegment = crypto.randomUUID();
    this.scopeId = parentScope
      ? `${parentScope.scopeId}${SCOPE_ID_SEPARATOR}${ownSegment}`
      : ownSegment;
  }

  protected abstract get scopeName(): string;

  /**
   * Checks whether this scope inherits from `possibleParent` by comparing cached scope name sets,
   * avoiding `instanceof` across realms and separately bundled copies of `@mosetta/di`.
   */
  inScopeOf(possibleParent: TConstructable<Scope>): boolean {
    const parentScopeName = Scope.getScopeNameOf(possibleParent);

    return this.scopeMeta.ancestorNames.has(parentScopeName);
  }

  /** Returns whether this scope instance equals `ancestorScopeId` or descends from it. */
  isDescendantOf(ancestorScopeId: string): boolean {
    return this.scopeId === ancestorScopeId
      || (
        this.scopeId.length > ancestorScopeId.length
        && this.scopeId.charCodeAt(ancestorScopeId.length) === 47
        && this.scopeId.startsWith(ancestorScopeId)
      );
  }

  toString(): string {
    const ctor = getConstructorOfPrototype(Object.getPrototypeOf(this));

    return `${ctor.name}:${this.fullScopeName}:${this.scopeId}`;
  }
}

export class GlobalScope extends Scope {
  private static __singleton?: GlobalScope;

  static singleton(): GlobalScope {
    // Lazy: constructing the singleton calls crypto.randomUUID() (scope id), which workerd forbids during
    // top-level module evaluation (only inside a request context). Defer creation to first use.
    return (GlobalScope.__singleton ??= new GlobalScope(undefined));
  }

  get scopeName(): string {
    return 'globalScope';
  }
}

/**
 * The scope of one rendered block (a module-tree node, a dock panel): every block owns one,
 * chained to the parent block's — the instance parent chain is what scoped registrations resolve
 * along (a child sees what its ancestors registered, a sibling does not). Extends GlobalScope so
 * globally-declared class services stay reachable from inside any block.
 */
export class BlockScope extends GlobalScope {
  get scopeName(): string {
    return 'blockScope';
  }
}
