import { AppError, Errors } from '@mosetta/core';
import { SingleDiToken } from '@mosetta/di';
import type { DiContainer } from '@mosetta/di';

export interface IScopeShown {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly revision: number;
  readonly manage: boolean;
  readonly resourceCount: number;
}
export interface IScopesShown {
  readonly revision: number;
  readonly create: boolean;
  readonly scopes: readonly IScopeShown[];
}
export type TScopeEdit = { readonly do: 'create'; readonly fields: { readonly title: string; readonly description: string } }
  | { readonly do: 'update'; readonly scopeId: string; readonly scopeRevision: number; readonly fields: { readonly title: string; readonly description: string } }
  | { readonly do: 'delete'; readonly scopeId: string; readonly scopeRevision: number };

/** A failed scope request, retaining conflicts without exposing a platform error or response body. */
export class ScopeRequestError extends AppError {
  constructor(message: string, readonly status: number, parentError?: Error) {
    super({ appErrorType: 'SCOPE_REQUEST', message, parentError });
  }
}

/** Parses the host's definitions and maps network/HTTP failures independently of any view. */
export class ScopesRepository {
  constructor(private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init)) {}

  private async request(path: string, init: RequestInit = {}): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(path, { ...init, credentials: 'same-origin', signal: AbortSignal.timeout(15_000) });
    } catch (error) {
      throw new ScopeRequestError('Scopes could not be reached. Try again.', 0, Errors.toError(error));
    }
    let value: unknown;
    try {
      value = await response.json();
    } catch (error) {
      throw new ScopeRequestError('The site returned an invalid scope response.', response.status, Errors.toError(error));
    }
    if (!response.ok) {
      const problem = value && typeof value === 'object' && 'error' in value ? value.error : null;
      const message = problem && typeof problem === 'object' && 'message' in problem && typeof problem.message === 'string'
        ? problem.message : `The site answered ${response.status}.`;
      throw new ScopeRequestError(message, response.status);
    }
    return value;
  }

  private static scope(value: unknown): IScopeShown {
    if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string'
      || !('title' in value) || typeof value.title !== 'string' || !('description' in value) || typeof value.description !== 'string'
      || !('revision' in value) || !Number.isSafeInteger(value.revision)) throw new ScopeRequestError('The site returned an invalid scope.', 0);
    const rawCount = 'resourceCount' in value && typeof value.resourceCount === 'number' && Number.isSafeInteger(value.resourceCount)
      ? value.resourceCount : 0;
    return {
      id: value.id,
      title: value.title,
      description: value.description,
      revision: value.revision as number,
      manage: 'manage' in value && value.manage === true,
      resourceCount: rawCount,
    };
  }

  async list(path: string): Promise<IScopesShown> {
    const value = await this.request(path, { headers: { accept: 'application/json' } });
    if (!value || typeof value !== 'object' || !('scopes' in value) || !Array.isArray(value.scopes)
      || !('revision' in value) || !Number.isSafeInteger(value.revision)) throw new ScopeRequestError('The site returned an invalid scope list.', 0);
    return { revision: value.revision as number, create: 'create' in value && value.create === true, scopes: value.scopes.map(ScopesRepository.scope) };
  }

  async change(path: string, revision: number, change: TScopeEdit): Promise<IScopeShown> {
    const value = await this.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ revision, change }) });
    if (!value || typeof value !== 'object' || !('scope' in value)) throw new ScopeRequestError('The site returned an invalid scope change.', 0);
    return ScopesRepository.scope(value.scope);
  }

  async remove(path: string, revision: number, target: { readonly scopeId: string; readonly scopeRevision: number }): Promise<string> {
    const value = await this.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision, change: { do: 'delete', scopeId: target.scopeId, scopeRevision: target.scopeRevision } }),
    });
    if (!value || typeof value !== 'object' || !('deletedScopeId' in value) || typeof value.deletedScopeId !== 'string') {
      throw new ScopeRequestError('The site returned an invalid scope deletion response.', 0);
    }
    return value.deletedScopeId;
  }
}

export const SCOPES_REPOSITORY_TOKEN = new SingleDiToken<ScopesRepository>('@mosetta/editor/scopes-repository');
export function ensureScopesRepository(di: DiContainer): ScopesRepository {
  if (!di.hasByToken(SCOPES_REPOSITORY_TOKEN)) di.registerValueOfToken(SCOPES_REPOSITORY_TOKEN, new ScopesRepository());
  return di.getByToken(SCOPES_REPOSITORY_TOKEN);
}
