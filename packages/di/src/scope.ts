// Layer 2 DI scope identity invariant:
// - `inScopeOf()` compares prototype-chain `scopeName` strings rather than `instanceof` so scope
//   matching remains safe across realms, V8 isolates, and separately bundled copies of `@mosetta/di`.
import { TConstructable } from './constructable';
import { DiInvalidScopeError, DiScopePrototypeError } from './errors';

type TScopeNameGetter = (() => string) | undefined;

export abstract class Scope {
  static getScopeNameOf(scopeType: TConstructable<Scope>): string {
    return Scope.getScopeNameGetter(scopeType.prototype)!.call({});
  }

  private static readonly separator = '->';

  private static getScopeNameGetter(
    prototype: unknown,
  ): TScopeNameGetter {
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
      throw new DiScopePrototypeError(prototype);
    }

    return prototype.constructor;
  }

  get fullScopeName(): string {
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
   * Checks whether this scope inherits from `possibleParent` by comparing scope name chains,
   * avoiding `instanceof` across separate copies of the Scope class.
   */
  inScopeOf(possibleParent: TConstructable<Scope>): boolean {
    const parentScopeName = Scope.getScopeNameOf(possibleParent);
    const currentScopeName = this.fullScopeName;

    return parentScopeName === currentScopeName
      || currentScopeName.includes(`${parentScopeName}${Scope.separator}`)
      || currentScopeName.includes(`${Scope.separator}${parentScopeName}`);
  }

  toString(): string {
    return `${this.getConstructorOfPrototype(this.getPrototype(this)).name}:${this.fullScopeName}:${this.scopeId}`;
  }

  private generateScopeId(): string {
    let scopeRow = '';
    let scope = this.parentScope;

    while (scope) {
      scopeRow += `:${scope.scopeId}`;
      scope = scope.parentScope;
    }

    return `${this.fullScopeName}__${scopeRow}:${crypto.randomUUID()}`;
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
 * The scope of one rendered BLOCK (a module-tree node, a dock panel): every block owns one,
 * chained to the parent block's — the INSTANCE parent chain is what scoped registrations resolve
 * along (a child sees what its ancestors registered, a sibling does not). Extends GlobalScope so
 * globally-declared class services stay reachable from inside any block.
 */
export class BlockScope extends GlobalScope {
  get scopeName(): string {
    return 'blockScope';
  }
}
