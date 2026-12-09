import type { TConstructable } from './constructable';
import {
  DiError,
  formatCyclePath,
  formatResolutionStack,
  readScopeNameSafe,
} from './diErrorBase';
import type { IDiResolutionStep } from './diErrorBase';
import type { Scope } from './scope';
import type { TAnyDiToken } from './tokens';

export { DiError } from './diErrorBase';
export type { IDiErrorOptions, IDiResolutionStep, TDiErrorExposure } from './diErrorBase';

export interface IDiNotFoundErrorOptions {
  readonly resolutionStack?: readonly IDiResolutionStep[];
  readonly hint?: string;
}

export interface IDiOutOfScopeErrorOptions {
  readonly token?: TAnyDiToken;
  readonly resolutionStack?: readonly IDiResolutionStep[];
  readonly hint?: string;
}

export interface IDiCircularErrorOptions {
  readonly implementation?: TConstructable;
  readonly source?: string;
  readonly cycle?: readonly IDiResolutionStep[];
}

export interface IDiValidationIssueSummary {
  readonly kind: string;
  readonly tokenName: string;
  readonly message: string;
}

export class DiInvalidTokenNameError extends DiError {
  constructor(readonly tokenName: string) {
    super({
      appErrorType: 'DI_INVALID_TOKEN_NAME',
      message: `Invalid DI token name "${tokenName}". Expected "<packageName>/<tokenPath>" (for example, "@mosetta/di/container" or "my-pkg/user-service").`,
    });
  }
}

export class DiUnknownTokenTypeError extends DiError {
  constructor(token: unknown, scope: Scope) {
    super({
      appErrorType: 'DI_UNKNOWN_TOKEN_TYPE',
      message: `Unknown token type: ${String(token)}\n\tScope: ${scope.toString()}`,
    });
  }
}

export class DiTokenNotFoundError extends DiError {
  readonly resolutionStack: readonly IDiResolutionStep[];

  constructor(
    readonly token: TAnyDiToken,
    readonly scope: Scope,
    options: IDiNotFoundErrorOptions = {},
  ) {
    const stackLine = formatResolutionStack(options.resolutionStack, token.tokenName);
    const hintLine = options.hint ? `\n\tHint: ${options.hint}` : '';

    super({
      appErrorType: 'DI_TOKEN_NOT_FOUND',
      message: `Token not found: ${token.toString()}\n\tScope: ${scope.toString()}${stackLine}${hintLine}\n\tRegister it with container.registerServices(...), container.registerValueOfToken(...), or container.registerFactory(...).`,
    });
    this.resolutionStack = options.resolutionStack ? [...options.resolutionStack] : [];
  }
}

export class DiScopeNotRegisteredError extends DiError {
  constructor(scope: Scope) {
    super({
      appErrorType: 'DI_SCOPE_NOT_REGISTERED',
      message: `Failed to resolve token: scope is not registered.\n\tScope: ${scope.toString()}\n\tCall container.registerScope(scope) before resolving or registering values in it.`,
    });
  }
}

export class DiMultiTokenImplementationAlreadyRegisteredError extends DiError {
  constructor(
    readonly tokenName: string,
    readonly implementation: TConstructable<unknown>,
  ) {
    super({
      appErrorType: 'DI_MULTI_TOKEN_IMPLEMENTATION_ALREADY_REGISTERED',
      message: `MultiDiToken(${tokenName}) implementation ${implementation.name} is already registered.`,
    });
  }
}

export class DiParamNotDefinedError extends DiError {
  constructor(called: string, paramName: string) {
    super({
      appErrorType: 'DI_PARAM_NOT_DEFINED',
      message: `${called}(..., ${paramName} <-- is not defined, ...)\n\tA token or scope may be referenced before its declaration.`,
    });
  }
}

export class DiOutOfScopeError extends DiError {
  readonly token?: TAnyDiToken;

  readonly resolutionStack: readonly IDiResolutionStep[];

  constructor(
    readonly scope: Scope,
    readonly requestedScope: TConstructable<Scope>,
    options: IDiOutOfScopeErrorOptions = {},
  ) {
    const tokenPrefix = options.token ? `${options.token.toString()}: ` : '';
    const stackLine = formatResolutionStack(options.resolutionStack, options.token?.tokenName);
    const hintLine = options.hint ? `\n\tHint: ${options.hint}` : '';

    super({
      appErrorType: 'DI_OUT_OF_SCOPE',
      message: `${tokenPrefix}${scope.toString()} is out of scope ${requestedScope.name}:${readScopeNameSafe(requestedScope)}${stackLine}${hintLine}`,
    });
    this.token = options.token;
    this.resolutionStack = options.resolutionStack ? [...options.resolutionStack] : [];
  }
}

export class DiMultipleImplementationOfSingleTokenError extends DiError {
  constructor(
    readonly tokenName: string,
    readonly otherImplementorName: string,
    readonly incomingSource?: string,
  ) {
    const incomingLine = incomingSource ? `\n\tIncoming registration: ${incomingSource}` : '';

    super({
      appErrorType: 'DI_DUPLICATED_TOKEN_IMPLEMENTATION',
      message: `SingleDiToken(${tokenName}) can have only one implementation.\n\tAlready registered by: ${otherImplementorName}${incomingLine}`,
    });
  }
}

export class DiInvalidServiceError extends DiError {
  constructor(readonly service: TConstructable) {
    super({
      appErrorType: 'DI_INVALID_SERVICE',
      message: `Service [${service.name}] must be decorated with @DiService() or @DiMultiService().`,
    });
  }
}

export class DiInvalidScopeError extends DiError {
  constructor(scopeConstructor: Function) {
    super({
      appErrorType: 'DI_INVALID_SCOPE',
      message: `Invalid scope class ${scopeConstructor.name}: getter [get scopeName(): string] must be implemented directly on the subclass.`,
    });
  }
}

export class DiScopePrototypeError extends DiError {
  constructor(prototype: unknown) {
    super({
      appErrorType: 'DI_INVALID_SCOPE_PROTOTYPE',
      message: `Constructor of ${String(prototype)} was not found.`,
    });
  }
}

export class DiGetByTokenFatalError extends DiError {
  constructor(
    readonly token: TAnyDiToken,
    readonly scope: Scope,
    readonly implementation?: TConstructable,
  ) {
    super({
      appErrorType: 'DI_GET_BY_TOKEN_FATAL',
      message: `Failed to resolve token due to missing scope metadata.\n\tToken: ${token.toString()}\n\tScope: ${scope.toString()}\n\tImplementation: ${implementation?.name}`,
    });
  }
}

export class DiCircularDependencyError extends DiError {
  readonly implementation?: TConstructable;

  readonly source: string;

  readonly cycle: readonly IDiResolutionStep[];

  readonly tokens: TAnyDiToken[];

  constructor(
    readonly scope: Scope,
    options: IDiCircularErrorOptions = {},
  ) {
    const cycle = options.cycle ? [...options.cycle] : [];
    const source = options.source ?? options.implementation?.name ?? 'unknown';
    const message = cycle.length > 0
      ? `Circular dependency: ${formatCyclePath(cycle)}`
      : `Circular dependency found: [${source}] depends on itself.`;

    super({
      appErrorType: 'DI_CIRCULAR_DEPENDENCY',
      message,
    });
    this.implementation = options.implementation;
    this.source = source;
    this.cycle = cycle;
    this.tokens = cycle.map((step) => step.token);
  }
}

export class DiValidationError extends DiError {
  constructor(readonly issues: readonly IDiValidationIssueSummary[]) {
    const lines = issues.map((issue, idx) => `  ${idx + 1}. [${issue.kind}] ${issue.message}`);

    super({
      appErrorType: 'DI_VALIDATION_FAILED',
      message: `DI container validation failed with ${issues.length} issue(s):\n${lines.join('\n')}`,
    });
  }
}
