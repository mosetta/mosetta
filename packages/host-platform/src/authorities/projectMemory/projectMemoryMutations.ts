import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { IProjectMemoryTarget, TProjectMemoryKind, TProjectMemoryResult } from '@mosetta/content';
import { PROJECT_MEMORY_KINDS } from '@mosetta/tenancy';
import type {
  IProjectMemoryStored,
  IResourceMutationIntent,
  IResourceOwnership,
  SqlProjectMemoryPrimary,
  SqlProjectMemoryRepository,
  TProjectMemoryIoGuard,
} from '@mosetta/tenancy';
import { HostPlatformError } from '../../errors';
import type { ProjectMemoryAuthority } from './projectMemoryAuthority';

/** Raised when project memory state changed concurrently and the caller must reload. */
export class MemoryConflict extends HostPlatformError {
  constructor() {
    super({
      appErrorType: 'MEMORY_CONFLICT',
      message: 'Project memory changed; reload before trying again',
      status: 409,
      exposure: 'public',
    });
  }
}

export const projectMemoryTargetOf = ({ resourceId, incarnation, accessVersion }: IResourceOwnership): IProjectMemoryTarget => ({
  resourceId,
  incarnation,
  accessVersion,
});

export const memoryConflictResult = (): TProjectMemoryResult => ({
  ok: false,
  code: 'CONFLICT',
  message: 'Project memory changed; reload before trying again',
});

export const memoryInvalidResult = (): TProjectMemoryResult => ({
  ok: false,
  code: 'INVALID_INPUT',
  message: 'Invalid project memory input',
});

export interface IMemoryMutationServices {
  readonly authority: ProjectMemoryAuthority;
  readonly primary: SqlProjectMemoryPrimary;
  readonly repository: SqlProjectMemoryRepository;
}

export async function loadMemoryTarget(services: IMemoryMutationServices, kind: TProjectMemoryKind, target: IProjectMemoryTarget): Promise<IResourceOwnership> {
  const admission = await services.authority.validate();
  const saved = await services.primary.read(services.authority.projectId, target.resourceId);
  admission.checkpoint();
  if (!saved || saved.kind !== PROJECT_MEMORY_KINDS[kind] || saved.incarnation !== target.incarnation || saved.accessVersion !== target.accessVersion
    || saved.state !== 'live' || saved.scopeId === null) throw new MemoryConflict();
  return saved;
}

export async function createMemoryEntry(
  services: IMemoryMutationServices,
  options: { readonly kind: TProjectMemoryKind; readonly lookupKey: string; readonly scopeId: string; readonly command: object; readonly payload: () => unknown },
): Promise<TProjectMemoryResult> {
  const { kind, lookupKey, scopeId, command, payload } = options;
  const admission = await services.authority.createScope(scopeId);
  const held = await services.primary.lookup(services.authority.projectId, PROJECT_MEMORY_KINDS[kind], lookupKey);
  admission.checkpoint();
  if (held) return memoryConflictResult();
  const ownership: IResourceOwnership = {
    projectId: services.authority.projectId,
    resourceId: crypto.randomUUID(),
    incarnation: crypto.randomUUID(),
    accessVersion: 1,
    kind: PROJECT_MEMORY_KINDS[kind],
    lookupKey,
    scopeId,
    state: 'live',
  };
  const operationId = crypto.randomUUID();
  const commandDigest = await ProjectCataloguePolicy.hash(JSON.stringify({ kind, action: 'create', target: projectMemoryTargetOf(ownership), command }));
  const intent: IResourceMutationIntent = {
    projectId: ownership.projectId,
    resourceId: ownership.resourceId,
    incarnation: ownership.incarnation,
    accessVersion: ownership.accessVersion,
    operationId,
    operation: 'save',
    payloadDigest: commandDigest,
    recovery: { payload: JSON.stringify({ domain: 'project-memory', commandDigest, requireRead: false }) },
  };
  try {
    const guard: TProjectMemoryIoGuard = async () => {
      const lease = await services.authority.mutation({ intent, ownership });
      lease.checkpoint();
      return { deadlineMs: lease.deadlineMs, checkpoint: () => lease.checkpoint() };
    };
    const rev = await services.repository.apply({
      operationId, commandDigest, resourceId: ownership.resourceId, incarnation: ownership.incarnation,
      kind, action: 'create', expectedRev: 0, payload: payload(),
    }, guard);
    const check = await services.authority.settlement({ intent, ownership });
    const created = await services.primary.createDirect({
      projectId: ownership.projectId, resourceId: ownership.resourceId, incarnation: ownership.incarnation,
      kind: ownership.kind, lookupKey: ownership.lookupKey, scopeId,
    }, check);
    if (!created) {
      await services.authority.mutation({ intent, ownership });
      if (await services.primary.lookup(ownership.projectId, ownership.kind, ownership.lookupKey)) return memoryConflictResult();
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    return { ok: true, target: projectMemoryTargetOf(ownership), ...(kind === 'notes' ? { rev } : {}) };
  } catch (error) {
    throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
  }
}

const isOwnershipUnchanged = (latest: IResourceOwnership | null, saved: IResourceOwnership): boolean => Boolean(
  latest && latest.state === 'live' && latest.incarnation === saved.incarnation
  && latest.accessVersion === saved.accessVersion && latest.scopeId === saved.scopeId,
);

export async function saveMemoryEntry(
  services: IMemoryMutationServices,
  options: {
    readonly kind: TProjectMemoryKind;
    readonly target: IProjectMemoryTarget;
    readonly command: object;
    readonly payload: (held: IProjectMemoryStored) => unknown;
    readonly requireRead?: boolean;
  },
): Promise<TProjectMemoryResult> {
  const { kind, target, command, payload, requireRead = false } = options;
  try {
    const saved = await loadMemoryTarget(services, kind, target);
    const operationId = crypto.randomUUID();
    const commandDigest = await ProjectCataloguePolicy.hash(JSON.stringify({ kind, action: 'save', target: projectMemoryTargetOf(saved), command }));
    const intent: IResourceMutationIntent = {
      projectId: saved.projectId, resourceId: saved.resourceId, incarnation: saved.incarnation, accessVersion: saved.accessVersion,
      operationId, operation: 'save', payloadDigest: commandDigest,
      recovery: { payload: JSON.stringify({ domain: 'project-memory', commandDigest, requireRead }) },
    };
    const guard: TProjectMemoryIoGuard = async () => {
      const lease = await services.authority.mutation({ intent, ownership: saved });
      const allowed = await services.primary.confirm(saved, lease.check);
      lease.checkpoint();
      if (!allowed) throw new IdentityError('FORBIDDEN');
      return { deadlineMs: lease.deadlineMs, checkpoint: () => lease.checkpoint() };
    };
    const held = await services.repository.read(saved.resourceId, saved.incarnation, kind, guard);
    if (!held) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const nextPayload = payload(held);
    try {
      const rev = await services.repository.apply({
        operationId, commandDigest, resourceId: saved.resourceId, incarnation: saved.incarnation,
        kind, action: 'save', expectedRev: held.rev, payload: nextPayload,
      }, guard);
      return { ok: true, target: projectMemoryTargetOf(saved), ...(kind === 'notes' ? { rev } : {}) };
    } catch (caught) {
      if (caught instanceof IdentityError && caught.code !== 'IDENTITY_UNAVAILABLE') throw caught;
      // Re-verify authority and inspect live ownership/revision so concurrent CAS races map to CONFLICT, not 503.
      await services.authority.mutation({ intent, ownership: saved });
      const latestOwnership = await services.primary.read(saved.projectId, saved.resourceId);
      if (!isOwnershipUnchanged(latestOwnership, saved)) return memoryConflictResult();
      const latestDoc = await services.repository.read(saved.resourceId, saved.incarnation, kind, guard);
      if (!latestDoc || latestDoc.rev !== held.rev) return memoryConflictResult();
      throw caught;
    }
  } catch (error) {
    if (error instanceof MemoryConflict) return memoryConflictResult();
    throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
  }
}

export async function moveMemoryEntry(
  services: IMemoryMutationServices,
  options: { readonly kind: TProjectMemoryKind; readonly target: IProjectMemoryTarget; readonly scopeId: string; readonly command: object },
): Promise<TProjectMemoryResult> {
  try {
    const saved = await loadMemoryTarget(services, options.kind, options.target);
    const operationId = crypto.randomUUID();
    const commandDigest = await ProjectCataloguePolicy.hash(JSON.stringify({ kind: options.kind, action: 'move', target: projectMemoryTargetOf(saved), command: options.command }));
    const intent: IResourceMutationIntent = {
      projectId: saved.projectId, resourceId: saved.resourceId, incarnation: saved.incarnation, accessVersion: saved.accessVersion,
      operationId, operation: 'move', payloadDigest: commandDigest,
      recovery: { payload: JSON.stringify({ domain: 'project-memory', commandDigest, requireRead: false }) },
      move: { lookupKey: saved.lookupKey, scopeId: options.scopeId },
    };
    const check = await services.authority.settlement({ intent, ownership: saved });
    const moved = await services.primary.moveDirect(saved, options.scopeId, check);
    if (!moved.ok) {
      await services.authority.mutation({ intent, ownership: saved });
      const latest = await services.primary.read(saved.projectId, saved.resourceId);
      if (!isOwnershipUnchanged(latest, saved)) return memoryConflictResult();
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    return { ok: true, target: { ...projectMemoryTargetOf(saved), accessVersion: moved.accessVersion } };
  } catch (error) {
    if (error instanceof MemoryConflict) return memoryConflictResult();
    throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
  }
}

export async function deleteMemoryEntry(
  services: IMemoryMutationServices,
  options: { readonly kind: TProjectMemoryKind; readonly target: IProjectMemoryTarget; readonly command: object },
): Promise<TProjectMemoryResult> {
  try {
    const saved = await loadMemoryTarget(services, options.kind, options.target);
    const operationId = crypto.randomUUID();
    const commandDigest = await ProjectCataloguePolicy.hash(JSON.stringify({ kind: options.kind, action: 'delete', target: projectMemoryTargetOf(saved), command: options.command }));
    const intent: IResourceMutationIntent = {
      projectId: saved.projectId, resourceId: saved.resourceId, incarnation: saved.incarnation, accessVersion: saved.accessVersion,
      operationId, operation: 'delete', payloadDigest: commandDigest,
      recovery: { payload: JSON.stringify({ domain: 'project-memory', commandDigest, requireRead: false }) },
    };
    const check = await services.authority.settlement({ intent, ownership: saved });
    const deleted = await services.primary.deleteDirect(saved, check);
    if (!deleted) {
      await services.authority.mutation({ intent, ownership: saved });
      const latest = await services.primary.read(saved.projectId, saved.resourceId);
      if (!isOwnershipUnchanged(latest, saved)) return memoryConflictResult();
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    try {
      const cleanupGuard: TProjectMemoryIoGuard = async () => {
        const lease = await services.authority.mutation({ intent, ownership: saved });
        lease.checkpoint();
        return { deadlineMs: lease.deadlineMs, checkpoint: () => lease.checkpoint() };
      };
      const held = await services.repository.read(saved.resourceId, saved.incarnation, options.kind, cleanupGuard);
      if (held) {
        await services.repository.apply({
          operationId, commandDigest, resourceId: saved.resourceId, incarnation: saved.incarnation,
          kind: options.kind, action: 'delete', expectedRev: held.rev, payload: held.payload,
        }, cleanupGuard);
      }
    } catch {
      // safe: ownership is already tombstoned so any orphaned internal row is permanently unreachable
    }
    return { ok: true, target: { ...projectMemoryTargetOf(saved), accessVersion: saved.accessVersion + 1 } };
  } catch (error) {
    if (error instanceof MemoryConflict) return memoryConflictResult();
    throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
  }
}
