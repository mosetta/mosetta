import { AppError } from '@mosetta/core';
import { TConstructable } from './constructable';
import { Scope } from './scope';
import { MultiDiToken, SingleDiToken, TAnyDiToken } from './tokens';

export class DiUnknownTokenTypeError extends AppError {
  constructor(
    token: unknown,
    scope: Scope,
  ) {
    super({
      appErrorType: 'DI_UNKNOWN_TOKEN_TYPE',
      message: `Unknown token type: ${String(token)}\n\tScope: ${scope.toString()}`,
    });
  }
}

export class DiTokenNotFoundError extends AppError {
  constructor(
    readonly token: TAnyDiToken,
    readonly scope: Scope,
  ) {
    super({
      appErrorType: 'DI_TOKEN_NOT_FOUND',
      message: `Token not found: [${token.toString()}\n\tScope: ${scope.toString()}]
\tTo register token call
\tcontainer.registerServices(ClassService)
\t\tor
\tcontainer.registerValueOfToken(token, value, scope)`,
    });
  }
}

export class DiScopeNotRegisteredError extends AppError {
  constructor(
    scope: Scope,
  ) {
    super({
      appErrorType: 'DI_SCOPE_NOT_REGISTERED',
      message: `Failed to get value by token.
\tScope not registered
\tScope: ${scope.toString()}
\tTo register scope call container.registerScope(scope) before getting token`,
    });
  }
}

export class DiMultiTokenImplementationAlreadyRegisteredError extends AppError {
  constructor(
    readonly tokenName: string,
    readonly implementation: TConstructable<unknown>,
  ) {
    super({
      appErrorType: 'DI_MULTI_TOKEN_IMPLEMENTATION_ALREADY_REGISTERED',
      message: `MultiToken(${tokenName}) implementation ${implementation.name} already registered`,
    });
  }
}

export class DiParamNotDefinedError extends AppError {
  constructor(
    called: string,
    paramName: string,
  ) {
    super({
      appErrorType: 'DI_PARAM_NOT_DEFINED',
      message: `${called}(..., ${paramName} <-- is not defined, ...)\n\tMay be variable used before declaration`,
    });
  }
}

export class DiOutOfScopeError extends AppError {
  constructor(
    readonly scope: Scope,
    readonly requestedScope: TConstructable<Scope>,
  ) {
    super({
      appErrorType: 'DI_OUT_OF_SCOPE',
      message: `${scope.toString()} is out of scope ${requestedScope.name}:${Scope.getScopeNameOf(requestedScope)}`,
    });
  }
}

export class DiMultipleImplementationOfSingleTokenError extends AppError {
  constructor(
    readonly tokenName: string,
    readonly otherImplementorName: string,
  ) {
    super({
      appErrorType: 'DI_DUPLICATED_TOKEN_IMPLEMENTATION',
      message: `SingleDiToken(${tokenName}) can have exactly one implementation\nAlready registered implementation ${otherImplementorName}`,
    });
  }
}

export class DiInvalidServiceError extends AppError {
  constructor(
    readonly service: TConstructable,
  ) {
    super({
      appErrorType: 'DI_INVALID_SERVICE',
      message: `Service [${service.name}] must be class marked by @DiService() or @DiMultiService() decorators`,
    });
  }
}

export class DiInvalidScopeError extends AppError {
  constructor(scopeConstructor: Function) {
    super({
      appErrorType: 'DI_INVALID_SCOPE',
      message: `Invalid implementation of scope ${scopeConstructor.name}\n\t[get scopeName(): string] not implemented`,
    });
  }
}

export class DiScopePrototypeError extends AppError {
  constructor(prototype: unknown) {
    super({
      appErrorType: 'DI_INVALID_SCOPE_PROTOTYPE',
      message: `constructor of ${String(prototype)} not found`,
    });
  }
}

export class DiGetByTokenFatalError extends AppError {
  constructor(
    readonly token: TAnyDiToken,
    readonly scope: Scope,
    readonly implementation?: TConstructable,
  ) {
    super({
      appErrorType: 'DI_GET_BY_TOKEN_FATAL',
      message: `Failed to get value by token. Reason is unknown. It's a bug. 
\tPlease report it to the package owner.
\tToken: ${token.toString()}
\tScope: ${scope.toString()}
\tImplementation: ${implementation?.name}`,
    });
  }
}

export class DiCircularDependencyError extends AppError {
  readonly tokens: TAnyDiToken[] = [];

  constructor(
    readonly implementation: TConstructable,
    readonly scope: Scope,
  ) {
    super({
      appErrorType: 'DI_CIRCULAR_DEPENDENCY',
      message: `Circular dependency found: implementation [${implementation.name}] request itself by its dependencies`,
    });
  }

  addTokenToPath(token: SingleDiToken<unknown> | MultiDiToken<unknown>): void {
    this.tokens.push(token);
  }
}
