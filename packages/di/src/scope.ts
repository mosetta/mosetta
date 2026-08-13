import { Constructable } from './constructable';
import { DiInvalidScopeError } from './errors';

type GetScopeNameGetter = (() => string) | undefined;

export abstract class Scope {
  static getScopeNameOf(scopeType: Constructable<Scope>) {
    return Scope.getScopeNameGetter(scopeType.prototype)!.call({});
  }

  private static readonly separator = '->';

  private static getScopeNameGetter(
    prototype: unknown,
  ): GetScopeNameGetter {
    return Object.getOwnPropertyDescriptor(prototype, 'scopeName')?.get;
  }

  readonly scopeId: string;

  constructor(
    readonly parentScope?: Scope,
  ) {
    const prototype = this.getPrototype(this);

    if (!Scope.getScopeNameGetter(prototype)) {
      throw new DiInvalidScopeError(
        this.getConstructorOfPrototype(prototype),
      );
    }

    this.scopeId = this.generateScopeId();
  }

  protected abstract get scopeName(): string;

  private getPrototype(value: unknown): unknown {
    return Object.getPrototypeOf(value);
  }

  private getConstructorOfPrototype(prototype: unknown): Function {
    if (!prototype || typeof prototype !== 'object' || !('constructor' in prototype)) {
      throw new Error(`constructor of ${prototype as string} not found`);
    }

    return prototype.constructor;
  }

  get fullScopeName() {
    let final = this.scopeName;
    let proto = this.getPrototype(this.getPrototype(this));

    while (proto) {
      const scopeNameGetter = Scope.getScopeNameGetter(proto);

      if (!scopeNameGetter) {
        break;
      }

      final = `${scopeNameGetter.call({})}${Scope.separator}${final}`;
      proto = this.getPrototype(proto);
    }

    return final;
  }

  /**
   * @description Is the B scope a child class of A scope
   *
   * we cant rely on instanceOf
   * because of different code sources
   *
   * (and different "instances" of Scope class)
   *
   * @param {Scope} possibleParent
   */
  inScopeOf(possibleParent: Constructable<Scope>) {
    // TODO: add validation on input type

    const parentScopeName = Scope.getScopeNameOf(possibleParent);
    const currentScopeName = this.fullScopeName;

    return parentScopeName === currentScopeName
      || currentScopeName.includes(`${parentScopeName}${Scope.separator}`)
      || currentScopeName.includes(`${Scope.separator}${parentScopeName}`);
  }

  toString() {
    return `${this.getConstructorOfPrototype(this.getPrototype(this)).name}:${this.fullScopeName}:${this.scopeId}`;
  }

  private generateScopeId() {
    let scopeRow = '';
    let scope = this.parentScope;

    while (scope) {
      scopeRow += `:${scope.scopeId}`;
      scope = scope.parentScope;
    }

    return `${this.fullScopeName}__${scopeRow}:${crypto.randomUUID()}`;
  }
}

// todo: asdasd

export class GlobalScope extends Scope {
  private static __singleton?: GlobalScope;

  static singleton() {
    // Lazy: constructing the singleton calls crypto.randomUUID() (scope id), which workerd forbids during
    // top-level module evaluation (only inside a request context). Defer creation to first use.
    return (GlobalScope.__singleton ??= new GlobalScope(undefined));
  }

  get scopeName() {
    return 'globalScope';
  }
}

/**
 * The scope of one rendered BLOCK (a module-tree node, a dock panel): every block owns one,
 * chained to the parent block's — the INSTANCE parent chain is what scoped registrations resolve
 * along (a child sees what its ancestors registered, a sibling does not). Extends GlobalScope so
 * globally-declared class services stay reachable from inside any block.
 */
export class BlockScope extends GlobalScope {
  get scopeName() {
    return 'blockScope';
  }
}
