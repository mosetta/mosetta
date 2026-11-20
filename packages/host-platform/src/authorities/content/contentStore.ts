import { IdentityError } from '@mosetta/identity';
import { StoreCapabilityCore } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import type { IResourceCatalogueSource } from '@mosetta/tenancy';
import type { IRootContentStoreBinding } from './contentExecutor';

/** Construct only from the primary descriptor and trusted deployment provider template of this invocation. */
export function contentStoreBinding(source: IResourceCatalogueSource, providers: (project: IResourceCatalogueSource['project']) => readonly IStoreConnector[],
  fetchImpl: typeof fetch = (request, init) => fetch(request, init)): IRootContentStoreBinding {
  if (source.project.status !== 'active' || source.sourceKey === null) throw new IdentityError('IDENTITY_UNAVAILABLE');
  const provider = providers(source.project).find((one) => one.store === 'content' && one.intent === 'read-write' && one.connector.transport === 's3');
  if (!provider) throw new IdentityError('INVALID_CONFIG');
  return { projectId: source.project.id, sourceKey: source.sourceKey, sourceGeneration: source.sourceGeneration,
    // Signing is complete before the private gate claims each actual HTTP send, including list pages.
    open: (gate) => new StoreCapabilityCore({ provider, mode: 'read-write' }, (request, init) => {
      const physical = { ...init, redirect: 'manual' as const };
      return gate(request, physical, () => fetchImpl(request, physical));
    }) };
}
