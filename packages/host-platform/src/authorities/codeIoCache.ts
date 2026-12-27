import type { IReleaseArtifactBinding } from '@mosetta/build/release-artifacts';
import type { IAccessProof } from '@mosetta/identity';
import type { IRootSourceAdmission } from '../bridges/sourcePolicyPort';
import type { IPermissionCatalogueSnapshot, ProjectPermissionCatalogues } from '../permissions/projectPermissions';
import type { IMaterializedSnapshotSlot, IResourceSourceSlot } from './resourceRuntime';
import type { TCodeIoProps } from './codeIoRuntime';

export interface ICachedPermissionSnapshot {
  readonly snapshot: IPermissionCatalogueSnapshot;
  readonly cachedAtMs: number;
}

/** Plain resolved values only — never cross-request Promises, RPC stubs, or DB handles. */
export interface ICodeIoInvocationCache {
  verifiedProof: IAccessProof | null;
  verifiedSourcePolicy: ({ readonly slot: 'platform' } & IRootSourceAdmission['seal']) | null;
  providerGeneration: { readonly key: string; readonly value: string } | null;
  readonly permissionSnapshots: Map<string, ICachedPermissionSnapshot>;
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

const OPERATION_CACHE_TTL_MS = 60_000;
const PERMISSION_SNAPSHOT_REUSE_MS = 2_000;
const MAX_OPERATION_CACHES = 64;
const invocationCaches = new WeakMap<TCodeIoProps, ICodeIoInvocationCache>();
const operationCaches = new Map<string, IOperationCacheEntry>();

function newInvocationCache(): ICodeIoInvocationCache {
  return {
    verifiedProof: null,
    verifiedSourcePolicy: null,
    providerGeneration: null,
    permissionSnapshots: new Map(),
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

/** Returns the bounded plain-data cache entry for one CodeIo operation across RPC hops. */
export function invocationCacheOf(props: TCodeIoProps): ICodeIoInvocationCache {
  const byRef = invocationCaches.get(props);
  if (byRef) return byRef;

  const opKey = operationCacheKeyOf(props);
  if (!opKey) {
    const cache = newInvocationCache();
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
  const cache = newInvocationCache();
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

function clonePermissionSnapshot(snapshot: IPermissionCatalogueSnapshot): IPermissionCatalogueSnapshot {
  return {
    entries: snapshot.entries.map((entry) => ({ ...entry })),
    checkedAtMs: snapshot.checkedAtMs,
    expiresAtMs: snapshot.expiresAtMs,
  };
}

/** Request-local permission port backed only by plain cloned snapshots (never cross-request Promises or RPC stubs). */
export function requestLocalPermissions(
  permissions: Pick<ProjectPermissionCatalogues, 'read' | 'snapshot'>,
  sharedSnapshots: Map<string, ICachedPermissionSnapshot>,
): Pick<ProjectPermissionCatalogues, 'read' | 'snapshot'> {
  const inFlight = new Map<string, Promise<IPermissionCatalogueSnapshot>>();
  return {
    read: (providers, disabled = []) => permissions.read(providers, disabled),
    async snapshot(providers, disabled = [], fresh = false) {
      const sources = providers.filter((provider) => provider.store === 'public-code' || provider.store === 'private-code');
      const key = JSON.stringify([sources, [...new Set(disabled)].sort()]);
      if (!fresh) {
        const now = Date.now();
        const held = sharedSnapshots.get(key);
        const ttlMs = held?.snapshot.expiresAtMs === null || held?.snapshot.expiresAtMs === undefined
          ? PERMISSION_SNAPSHOT_REUSE_MS
          : Math.max(0, Math.min(PERMISSION_SNAPSHOT_REUSE_MS, held.snapshot.expiresAtMs - held.snapshot.checkedAtMs));
        if (held && now >= held.cachedAtMs && now < held.cachedAtMs + ttlMs) {
          return clonePermissionSnapshot(held.snapshot);
        }
      }
      const pending = inFlight.get(key);
      if (pending) return clonePermissionSnapshot(await pending);
      const loading = Promise.resolve(permissions.snapshot(providers, disabled, fresh))
        .then((loaded) => {
          sharedSnapshots.set(key, { snapshot: clonePermissionSnapshot(loaded), cachedAtMs: Date.now() });
          return loaded;
        })
        .finally(() => {
          if (inFlight.get(key) === loading) inFlight.delete(key);
        });
      inFlight.set(key, loading);
      return clonePermissionSnapshot(await loading);
    },
  };
}
