import type { IReleaseArtifactBinding } from '@mosetta/build/release-artifacts';
import { IdentityError, IdentitySecrets } from '@mosetta/identity';
import type { AccessPassVerifier, IAccessProof } from '@mosetta/identity';
import type { IProjectRecord } from '@mosetta/tenancy';
import { SqlProjectCataloguePublish, SqlProjectIo, SqlProjectResourceCatalogues } from '@mosetta/tenancy';
import type { IProjectIoOperation } from '@mosetta/tenancy';
import type { IStoreConnector } from '@mosetta/stores';
import { requestScopedPermissions } from './content/contentRuntime';
import type { ProjectPermissionCatalogues } from '../permissions/projectPermissions';
import { rootResourceRuntime } from './resourceRuntime';
import type { IMaterializedSnapshotSlot, IResourceSourceSlot, IRootResourceRuntimeConfig } from './resourceRuntime';
import type { IRootSourceAdmission, IRootSourcePolicyPort } from '../bridges/sourcePolicyPort';
import { FixedCredentialProjectAuthority } from './projectIoAuthority';
import { codeIoPermission, codeProviderGeneration, mutableCodeIo } from './codeIo';
import type { TCodeIoOperation } from './codeIo';
import type { ICodeIoRuntime } from './codeIoProtocol';

interface ICodeInvocation {
  readonly credential: string;
  readonly expiresAtMs: number;
  readonly operation: IProjectIoOperation;
  readonly codeOperation: TCodeIoOperation;
}

/** Native props only. A Root route never claims that a router module ran. */
export type TCodeIoProps = ICodeInvocation & (
  | { readonly mode: 'root-route' }
  | { readonly mode: 'source'; readonly sourceAdmission: IRootSourceAdmission }
);

export interface IRootCodeIoConfig extends IRootResourceRuntimeConfig {
  readonly cabinetProjectId: string;
  readonly operatorPermission?: string | null;
  readonly storeFetch?: typeof fetch;
  readonly sources: IRootSourcePolicyPort;
  /** Return null if the actual primary descriptor no longer owns this configured target. */
  target(project: IProjectRecord, name: string): { readonly public: IStoreConnector; readonly private: IStoreConnector } | null;
}

interface ICodeIoInvocationCache {
  verifiedProof: IAccessProof | null;
  verifiedSourcePolicy: ({ readonly slot: 'platform' } & IRootSourceAdmission['seal']) | null;
  providerGeneration: { readonly key: string; readonly value: string } | null;
  readonly permissions: Pick<ProjectPermissionCatalogues, 'read' | 'snapshot'>;
  readonly materializedSnapshot: IMaterializedSnapshotSlot;
  readonly sourceSlot: IResourceSourceSlot;
  readonly verifiedBindings: Map<string, IReleaseArtifactBinding>;
}

const SOURCE_DISALLOWED_OPS = new Set<TCodeIoOperation>(['release.sources', 'release.settle', 'builder.edit', 'builder.release']);
const invocationCaches = new WeakMap<TCodeIoProps, ICodeIoInvocationCache>();

function invocationCacheOf(config: IRootCodeIoConfig, props: TCodeIoProps): ICodeIoInvocationCache {
  let cache = invocationCaches.get(props);
  if (!cache) {
    cache = {
      verifiedProof: null,
      verifiedSourcePolicy: null,
      providerGeneration: null,
      permissions: requestScopedPermissions(config.permissions),
      materializedSnapshot: { current: null },
      sourceSlot: { current: null },
      verifiedBindings: new Map(),
    };
    invocationCaches.set(props, cache);
  }
  return cache;
}

async function verifyCodeIoCredential(config: IRootCodeIoConfig, props: TCodeIoProps, cache: ICodeIoInvocationCache): Promise<IAccessProof> {
  if (!props || !['root-route', 'source'].includes(props.mode) || props.codeOperation === undefined
    || (props.mode === 'source' && SOURCE_DISALLOWED_OPS.has(props.codeOperation))) {
    throw new IdentityError('INVALID_PASS');
  }
  if (cache.verifiedProof) {
    if (props.expiresAtMs !== cache.verifiedProof.expiresAt * 1000 || cache.verifiedProof.expiresAt * 1000 <= Date.now()) {
      throw new IdentityError('INVALID_PASS');
    }
    return cache.verifiedProof;
  }
  const proof = await config.verifier.verify(props.credential);
  if (props.expiresAtMs !== proof.expiresAt * 1000 || proof.expiresAt * 1000 <= Date.now()
    || JSON.stringify(proof) !== JSON.stringify(props.operation.originalProof)
    || codeIoPermission(props.codeOperation) !== props.operation.permission) throw new IdentityError('INVALID_PASS');
  if (await IdentitySecrets.hash(props.credential) !== props.operation.credentialKey) throw new IdentityError('INVALID_PASS');
  cache.verifiedProof = proof;
  return proof;
}

function cachedVerifierFor(verifier: AccessPassVerifier, credential: string, proof: IAccessProof): AccessPassVerifier {
  return {
    verify: (token: string): Promise<IAccessProof> => {
      if (token !== credential) return verifier.verify(token);
      if (proof.expiresAt * 1000 <= Date.now()) return Promise.reject(new IdentityError('INVALID_PASS'));
      return Promise.resolve(proof);
    },
  } as AccessPassVerifier;
}

async function resolveProviderGeneration(
  target: { readonly public: IStoreConnector; readonly private: IStoreConnector },
  cache: ICodeIoInvocationCache,
): Promise<string> {
  const pair = [target.public, target.private];
  const key = JSON.stringify(pair.map((p) => [p.name, p.store, p.connector.transport === 's3' ? [p.connector.endpoint, p.connector.bucket, p.connector.prefix ?? ''] : '']));
  if (cache.providerGeneration?.key === key) return cache.providerGeneration.value;
  const value = await codeProviderGeneration(pair);
  cache.providerGeneration = { key, value };
  return value;
}

async function resolveSourcePolicy(
  config: IRootCodeIoConfig,
  props: TCodeIoProps,
  cache: ICodeIoInvocationCache,
): Promise<(() => Promise<{ slot: 'platform' } & IRootSourceAdmission['seal']>) | undefined> {
  if (props.mode !== 'source') {
    if (props.operation.sourcePolicy) throw new IdentityError('FORBIDDEN');
    return undefined;
  }
  if (!cache.verifiedSourcePolicy) {
    if (props.sourceAdmission.slot !== 'platform') throw new IdentityError('FORBIDDEN');
    await config.sources.check(props.sourceAdmission);
    const selectedPolicy = { slot: 'platform' as const, ...props.sourceAdmission.seal };
    if (JSON.stringify(selectedPolicy) !== JSON.stringify(props.operation.sourcePolicy)) throw new IdentityError('FORBIDDEN');
    cache.verifiedSourcePolicy = selectedPolicy;
  }
  const seal = cache.verifiedSourcePolicy;
  // Primary SQL `ROOT_SOURCE_POLICY_GUARD` still enforces the live deployment/pin state on every confirm/step.
  return () => Promise.resolve(seal);
}

async function loadCodeIoResourceState(
  config: IRootCodeIoConfig,
  props: TCodeIoProps,
  options: {
    readonly cache: ICodeIoInvocationCache;
    readonly verifier: AccessPassVerifier;
    readonly sourcePolicy?: () => Promise<{ slot: 'platform' } & IRootSourceAdmission['seal']>;
  },
) {
  const { cache, verifier, sourcePolicy } = options;
  const selected = props.operation.target;
  const pending = await config.database.prepare('SELECT state FROM project_io_catalogues WHERE operation_id=?').bind(props.operation.id).first<{ state: string }>();
  if (pending) {
    cache.materializedSnapshot.current = null;
    cache.sourceSlot.current = null;
  }
  const scopedConfig: IRootCodeIoConfig = { ...config, verifier, permissions: cache.permissions };
  const runtime = pending
    ? { source: await new SqlProjectResourceCatalogues(config.database).source(selected.projectId), current: null }
    : await rootResourceRuntime(scopedConfig, selected.projectId, props.credential, {
      ...(sourcePolicy ? { sourcePolicy } : {}),
      reuseMaterializedSnapshot: true,
      materializedSnapshotSlot: cache.materializedSnapshot,
      sourceSlot: cache.sourceSlot,
    });
  if (runtime.source.project.ready !== true || runtime.source.sourceKey !== selected.sourceKey
    || runtime.source.sourceGeneration !== selected.sourceGeneration + (pending ? 1 : 0)) throw new IdentityError('FORBIDDEN');
  return runtime;
}

/** Recreate from each native event's env; neither the runtime nor RPCs enter a warm config. */
export async function rootCodeIoRuntime(config: IRootCodeIoConfig, props: TCodeIoProps): Promise<ICodeIoRuntime> {
  const cache = invocationCacheOf(config, props);
  const proof = await verifyCodeIoCredential(config, props, cache);
  const verifier = cachedVerifierFor(config.verifier, props.credential, proof);
  const selected = props.operation.target;
  const sourcePolicy = await resolveSourcePolicy(config, props, cache);
  const runtime = await loadCodeIoResourceState(config, props, { cache, verifier, sourcePolicy });
  const target = config.target(runtime.source.project, selected.name);
  if (!target) throw new IdentityError('FORBIDDEN');
  const providerGeneration = await resolveProviderGeneration(target, cache);
  if (providerGeneration !== selected.providerGeneration) throw new IdentityError('FORBIDDEN');
  const palette = selected.name.startsWith('palettes/');
  const operatorPermission = (config.operatorPermission ?? '').trim();
  if (!palette && (selected.projectId !== config.cabinetProjectId || !operatorPermission)) throw new IdentityError('FORBIDDEN');
  const authority = new FixedCredentialProjectAuthority(props.credential, selected.projectId, props.operation.permission,
    verifier, runtime.current!, sourcePolicy, palette ? [] : [operatorPermission]);
  const executor = new SqlProjectIo(config.database, () => authority.read(selected));
  const catalogue = new SqlProjectCataloguePublish(config.database, props.operation, () => authority.read(selected));
  return {
    ...target,
    operation: props.codeOperation,
    physical: {
      executor,
      operation: props.operation,
      handle: mutableCodeIo(props.codeOperation) ? await executor.resume(props.operation) : null,
      providerGeneration,
      catalogue,
      releaseStores: target,
      verifiedBindings: cache.verifiedBindings,
    },
  };
}
