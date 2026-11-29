import { AppError } from '@mosetta/core';
import { ProjectAllowances } from '@mosetta/server-action/access';
import { StoreConnectors } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { metaPath } from '@mosetta/content/paths';
import type { TContentKind } from '@mosetta/content';

export interface ISavedResourceScope {
  readonly scopeId: string;
  readonly accessVersion: number;
}

/** Bound by the host to one project's content store, independently of request parameters. */
export interface IResourceScopes {
  read(kind: TContentKind, name: string): Promise<ISavedResourceScope | null>;
}

export class ResourceScopeError extends AppError {
  constructor(status: number) {
    super({ appErrorType: 'RESOURCE_SCOPE', message: `Resource scope lookup failed (${status})` });
  }
}

export class StoredResourceScopes implements IResourceScopes {
  private readonly stores: StoreConnectors;

  constructor(providers: readonly IStoreConnector[], fetchImpl?: typeof fetch) {
    this.stores = new StoreConnectors(providers, fetchImpl);
  }

  async read(kind: TContentKind, name: string): Promise<ISavedResourceScope | null> {
    const store = this.stores.pick('content', 'get');
    if (!store) throw new ResourceScopeError(501);
    const response = await store.get(metaPath(kind, name));
    if (response.status === 404) {
      await response.body?.cancel(); return null;
    }
    if (!response.ok) {
      await response.body?.cancel(); throw new ResourceScopeError(response.status);
    }
    const value = await response.json() as Partial<ISavedResourceScope> | null;
    return value && ProjectAllowances.isId(value.scopeId) && Number.isSafeInteger(value.accessVersion) && value.accessVersion! > 0
      ? { scopeId: value.scopeId, accessVersion: value.accessVersion! } : null;
  }
}
