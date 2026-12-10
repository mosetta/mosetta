import { COMMON_SCOPE } from '@mosetta/server-action/access';
import { ScopeFields } from '../scopes';
import type { IProjectScope, IScopeFields, TScopeDeleteResult, TScopeWriteResult } from '../scopes';

export interface IMemoryScopeStorePorts {
  readonly now: () => string;
  readonly newId: () => string;
  readonly roleRevisions: Map<string, number>;
}

export interface IMemoryUpdateScopeInput {
  readonly projectId: string;
  readonly scopeId: string;
  readonly revision: number;
  readonly fields: IScopeFields;
  readonly accessRevision?: number;
}

/** In-memory project scope storage coordinated with project role revisions. */
export class MemoryScopeStore {
  private readonly scopeLists = new Map<string, Map<string, IProjectScope>>();

  constructor(private readonly ports: IMemoryScopeStorePorts) {}

  initProject(projectId: string, createdAt: string): void {
    const common = ScopeFields.common(projectId, createdAt);
    this.scopeLists.set(projectId, new Map([[common.id, common]]));
  }

  removeProject(projectId: string): void {
    this.scopeLists.delete(projectId);
  }

  scopeIds(projectId: string): string[] {
    return [...(this.scopeLists.get(projectId)?.keys() ?? [])];
  }

  scopes(projectId: string): IProjectScope[] {
    return ScopeFields.sorted([...(this.scopeLists.get(projectId)?.values() ?? [])]);
  }

  scope(projectId: string, scopeId: string): IProjectScope | null {
    const found = this.scopeLists.get(projectId)?.get(scopeId);
    return found ? { ...found } : null;
  }

  createScope(projectId: string, fields: IScopeFields, accessRevision?: number): TScopeWriteResult {
    const normalized = ScopeFields.of(fields);
    if (!normalized) return { ok: false, code: 'INVALID_SCOPE' };
    const scopes = this.scopeLists.get(projectId);
    if (!scopes) return { ok: false, code: 'NO_PROJECT' };
    if (accessRevision !== undefined && this.ports.roleRevisions.get(projectId) !== accessRevision) {
      return { ok: false, code: 'CONFLICT' };
    }
    if ([...scopes.values()].some((scope) => scope.title.toLowerCase() === normalized.key)) {
      return { ok: false, code: 'TITLE_TAKEN' };
    }
    const id = ScopeFields.idOf(this.ports.newId());
    if (scopes.has(id)) return { ok: false, code: 'CONFLICT' };
    const scope: IProjectScope = {
      projectId,
      id,
      title: normalized.title,
      description: normalized.description,
      revision: 1,
      createdAt: this.ports.now(),
    };
    scopes.set(id, scope);
    this.ports.roleRevisions.set(projectId, this.ports.roleRevisions.get(projectId)! + 1);
    return { ok: true, scope: { ...scope } };
  }

  updateScope(input: IMemoryUpdateScopeInput): TScopeWriteResult {
    const { projectId, scopeId, revision, fields, accessRevision } = input;
    const normalized = ScopeFields.of(fields);
    if (!normalized) return { ok: false, code: 'INVALID_SCOPE' };
    if (!Number.isSafeInteger(revision) || revision < 1) return { ok: false, code: 'CONFLICT' };
    const scopes = this.scopeLists.get(projectId);
    const previous = scopes?.get(scopeId);
    if (!previous) return { ok: false, code: 'NOT_FOUND' };
    if (accessRevision !== undefined && this.ports.roleRevisions.get(projectId) !== accessRevision) {
      return { ok: false, code: 'CONFLICT' };
    }
    if (revision !== previous.revision) return { ok: false, code: 'CONFLICT' };
    if ([...scopes!.values()].some((scope) => scope.id !== scopeId && scope.title.toLowerCase() === normalized.key)) {
      return { ok: false, code: 'TITLE_TAKEN' };
    }
    const scope: IProjectScope = {
      ...previous,
      title: normalized.title,
      description: normalized.description,
      revision: previous.revision + 1,
    };
    scopes!.set(scopeId, scope);
    this.ports.roleRevisions.set(projectId, this.ports.roleRevisions.get(projectId)! + 1);
    return { ok: true, scope: { ...scope } };
  }

  deleteScope(input: { readonly projectId: string; readonly scopeId: string; readonly revision: number; readonly accessRevision?: number }): TScopeDeleteResult {
    const { projectId, scopeId, revision, accessRevision } = input;
    if (scopeId === COMMON_SCOPE) return { ok: false, code: 'PROTECTED_SCOPE' };
    if (!Number.isSafeInteger(revision) || revision < 1) return { ok: false, code: 'CONFLICT' };
    const scopes = this.scopeLists.get(projectId);
    if (!scopes) return { ok: false, code: 'NO_PROJECT' };
    const existing = scopes.get(scopeId);
    if (!existing) return { ok: false, code: 'NOT_FOUND' };
    if (accessRevision !== undefined && this.ports.roleRevisions.get(projectId) !== accessRevision) return { ok: false, code: 'CONFLICT' };
    if (existing.revision !== revision) return { ok: false, code: 'CONFLICT' };
    if ((existing.resourceCount ?? 0) > 0) return { ok: false, code: 'SCOPE_IN_USE' };
    scopes.delete(scopeId);
    this.ports.roleRevisions.set(projectId, this.ports.roleRevisions.get(projectId)! + 1);
    return { ok: true, scopeId };
  }
}
