import type { IGcBindingInventory } from '../gc/gcTypes';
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
  readonly retiredCodeStores?: (subdomain: string) => readonly IStoreConnector[] | null;
  readonly bindingInventory?: () => Promise<IGcBindingInventory>;
  readonly sources: IRootSourcePolicyPort;
  /** Return null if the actual primary descriptor no longer owns this configured target. */
  target(project: IProjectRecord, name: string): { readonly public: IStoreConnector; readonly private: IStoreConnector } | null;
}

interface ICodeIoInvocationCache {
  verifiedProof: IAccessProof | null;
  verifyingProof: Promise<IAccessProof> | null;
  verifiedSourcePolicy: ({ readonly slot: 'platform' } & IRootSourceAdmission['seal']) | null;
  providerGeneration: { readonly key: string; readonly value: string } | null;
  loadingRuntime: Promise<Awaited<ReturnType<typeof rootResourceRuntime>>> | null;
  readonly permissions: Pick<ProjectPermissionCatalogues, 'read' | 'snapshot'>;
  readonly materializedSnapshot: IMaterializedSnapshotSlot;
  readonly sourceSlot: IResourceSourceSlot;
  readonly verifiedBindings: Map<string, IReleaseArtifactBinding>;
}

interface IOperationCacheEntry {
  readonly credential: string;
  readonly expiresAtMs: number;
  readonly sourceAdmissionJson: string;
  readonly originalProofJson: string;
  readonly cacheExpiresAtMs: number;
  readonly cache: ICodeIoInvocationCache;
}

const SOURCE_DISALLOWED_OPS = new Set<TCodeIoOperation>(['release.sources', 'release.settle', 'builder.edit', 'builder.release']);
const OPERATION_CACHE_TTL_MS = 60_000;
const MAX_OPERATION_CACHES = 64;
const invocationCaches = new WeakMap<TCodeIoProps, ICodeIoInvocationCache>();
const operationCaches = new Map<string, IOperationCacheEntry>();

function newInvocationCache(config: IRootCodeIoConfig): ICodeIoInvocationCache {
  return {
    verifiedProof: null,
    verifyingProof: null,
    verifiedSourcePolicy: null,
    providerGeneration: null,
    loadingRuntime: null,
    permissions: requestScopedPermissions(config.permissions),
    materializedSnapshot: { current: null },
    sourceSlot: { current: null },
    verifiedBindings: new Map(),
  };
}

function operationCacheKeyOf(props: TCodeIoProps): string | null {
  const op = props?.operation;
  if (!op || typeof op.id !== 'string' || !op.id || typeof props.codeOperation !== 'string') return null;
  return `${op.id}:${props.codeOperation}:${props.mode}:${op.target?.projectId ?? ''}:${op.target?.name ?? ''}:${op.credentialKey ?? ''}`;
}

function matchesOperationCache(
  held: IOperationCacheEntry | undefined,
  props: TCodeIoProps,
  check: { readonly now: number; readonly sourceAdmissionJson: string; readonly originalProofJson: string },
): held is IOperationCacheEntry {
  return Boolean(
    held
    && held.cacheExpiresAtMs > check.now
    && held.credential === props.credential
    && held.expiresAtMs === props.expiresAtMs
    && held.sourceAdmissionJson === check.sourceAdmissionJson
    && held.originalProofJson === check.originalProofJson,
  );
}

function pruneOperationCaches(now: number): void {
  for (const [key, entry] of operationCaches) {
    if (entry.cacheExpiresAtMs <= now || operationCaches.size >= MAX_OPERATION_CACHES) {
      operationCaches.delete(key);
    }
    if (operationCaches.size < MAX_OPERATION_CACHES) break;
  }
}

function invocationCacheOf(config: IRootCodeIoConfig, props: TCodeIoProps): ICodeIoInvocationCache {
  const byRef = invocationCaches.get(props);
  if (byRef) return byRef;

  const opKey = operationCacheKeyOf(props);
  if (!opKey) {
    const cache = newInvocationCache(config);
    invocationCaches.set(props, cache);
    return cache;
  }

  const now = Date.now();
  const sourceAdmissionJson = props.mode === 'source' ? JSON.stringify(props.sourceAdmission ?? null) : '';
  const originalProofJson = JSON.stringify(props.operation?.originalProof ?? null);
  const held = operationCaches.get(opKey);
  if (matchesOperationCache(held, props, { now, sourceAdmissionJson, originalProofJson })) {
    invocationCaches.set(props, held.cache);
    return held.cache;
  }
  if (held) operationCaches.delete(opKey);
  pruneOperationCaches(now);
  const cache = newInvocationCache(config);
  operationCaches.set(opKey, {
    credential: props.credential,
    expiresAtMs: props.expiresAtMs,
    sourceAdmissionJson,
    originalProofJson,
    cacheExpiresAtMs: Math.min(props.expiresAtMs, now + OPERATION_CACHE_TTL_MS),
    cache,
  });
  invocationCaches.set(props, cache);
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
  if (cache.verifyingProof) {
    return cache.verifyingProof;
  }
  const verifying = (async (): Promise<IAccessProof> => {
    const proof = await config.verifier.verify(props.credential);
    if (props.expiresAtMs !== proof.expiresAt * 1000 || proof.expiresAt * 1000 <= Date.now()
      || JSON.stringify(proof) !== JSON.stringify(props.operation.originalProof)
      || codeIoPermission(props.codeOperation) !== props.operation.permission) throw new IdentityError('INVALID_PASS');
    if (await IdentitySecrets.hash(props.credential) !== props.operation.credentialKey) throw new IdentityError('INVALID_PASS');
    cache.verifiedProof = proof;
    return proof;
  })().finally(() => {
    if (cache.verifyingProof === verifying) cache.verifyingProof = null;
  });
  cache.verifyingProof = verifying;
  return verifying;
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
    cache.loadingRuntime = null;
  }
  const scopedConfig: IRootCodeIoConfig = { ...config, verifier, permissions: cache.permissions };
  const loadFresh = (): Promise<Awaited<ReturnType<typeof rootResourceRuntime>>> => {
    if (cache.loadingRuntime) return cache.loadingRuntime;
    const loading = rootResourceRuntime(scopedConfig, selected.projectId, props.credential, {
      ...(sourcePolicy ? { sourcePolicy } : {}),
      reuseMaterializedSnapshot: true,
      materializedSnapshotSlot: cache.materializedSnapshot,
      sourceSlot: cache.sourceSlot,
    }).finally(() => {
      if (cache.loadingRuntime === loading) cache.loadingRuntime = null;
    });
    cache.loadingRuntime = loading;
    return loading;
  };
  const runtime = pending
    ? { source: await new SqlProjectResourceCatalogues(config.database).source(selected.projectId), current: null }
    : await loadFresh();
  if (runtime.source.project.ready !== true || runtime.source.sourceKey !== selected.sourceKey
    || runtime.source.sourceGeneration !== selected.sourceGeneration + (pending ? 1 : 0)) throw new IdentityError('FORBIDDEN');
  return runtime;
}

/** Recreate from each native event's env; neither the runtime nor RPCs enter a warm config. */
export async function rootCodeIoRuntime(
  config: IRootCodeIoConfig,
  props: TCodeIoProps,
  options?: { readonly fresh?: boolean },
): Promise<ICodeIoRuntime> {
  const cache = invocationCacheOf(config, props);
  if (options?.fresh) {
    cache.materializedSnapshot.current = null;
    cache.sourceSlot.current = null;
    cache.loadingRuntime = null;
  }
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
