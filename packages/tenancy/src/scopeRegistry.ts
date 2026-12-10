import { AccessPolicy, COMMON_SCOPE, ProjectAllowances, RolePolicy } from '@mosetta/server-action/access';
import type { IOperationDefinition } from '@mosetta/server-action/access';
import { ScopeFields } from './scopes';
import type { IScopeFields, TScopeDeleteResult, TScopeWriteResult, IProjectScopesRegistry } from './scopes';
import type { IProjectRolesRegistry } from './roleRegistry';
import type { IRoleActor } from './roleChanges';

export type TScopeChange = { readonly do: 'create'; readonly fields: IScopeFields }
  | { readonly do: 'update'; readonly scopeId: string; readonly scopeRevision: number; readonly fields: IScopeFields }
  | { readonly do: 'delete'; readonly scopeId: string; readonly scopeRevision: number };
export type TScopeMutationResult = TScopeWriteResult | TScopeDeleteResult
  | { readonly ok: false; readonly code: 'NOT_ALLOWED' | 'INVALID_CHANGE' };

function hasExactKeys(value: object, keys: readonly string[]): boolean {
  return keys.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => keys.includes(key));
}

function validScopeTarget(scopeId: string, scopeRevision: number): boolean {
  return ProjectAllowances.isId(scopeId) && Number.isSafeInteger(scopeRevision) && scopeRevision >= 1;
}

/** Checks current roles and commits scope display/deletion changes at that same authorization revision. */
export class ProjectScopeRegistry {
  constructor(private readonly registry: IProjectScopesRegistry & Pick<IProjectRolesRegistry, 'roleState'>,
    private readonly operations: readonly IOperationDefinition[]) {}

  static valid(change: TScopeChange): boolean {
    if (!change || typeof change !== 'object' || Array.isArray(change)) return false;
    if (change.do === 'create') return hasExactKeys(change, ['do', 'fields']) && ScopeFields.of(change.fields) !== null;
    if (change.do === 'update') {
      return hasExactKeys(change, ['do', 'fields', 'scopeId', 'scopeRevision'])
        && ScopeFields.of(change.fields) !== null && validScopeTarget(change.scopeId, change.scopeRevision);
    }
    if (change.do === 'delete') {
      return hasExactKeys(change, ['do', 'scopeId', 'scopeRevision']) && validScopeTarget(change.scopeId, change.scopeRevision);
    }
    return false;
  }

  private commit(projectId: string, revision: number, change: TScopeChange): Promise<TScopeMutationResult> {
    if (change.do === 'create') return this.registry.createScope(projectId, change.fields, revision);
    if (change.do === 'update') return this.registry.updateScope(projectId, change.scopeId, change.scopeRevision, change.fields, revision);
    if (change.scopeId === COMMON_SCOPE) return Promise.resolve({ ok: false, code: 'PROTECTED_SCOPE' });
    if (!this.registry.deleteScope) return Promise.resolve({ ok: false, code: 'INVALID_CHANGE' });
    return this.registry.deleteScope(projectId, change.scopeId, change.scopeRevision, revision);
  }

  async change(
    ...args: [projectId: string, revision: number, actor: IRoleActor, change: TScopeChange]
  ): Promise<TScopeMutationResult> {
    const [projectId, revision, actor, change] = args;
    if (!ProjectScopeRegistry.valid(change)) return { ok: false, code: 'INVALID_CHANGE' };
    if (!Number.isSafeInteger(revision) || revision < 1) return { ok: false, code: 'CONFLICT' };
    const state = await this.registry.roleState(projectId, [actor.userId]);
    if (!state) return { ok: false, code: 'NO_PROJECT' };
    if (state.projectId !== projectId || state.revision !== revision) return { ok: false, code: 'CONFLICT' };
    const access = new AccessPolicy(projectId, state.scopeIds);
    const roles = new RolePolicy(projectId, state.roles, state.scopeIds, this.operations);
    const current = roles.expand(state.members.filter((one) => one.userId === actor.userId).map(({ roleId }) => ({ roleId })));
    const may = actor.ceiling === undefined ? current : access.intersect({ may: current }, actor.ceiling);
    const permission = change.do === 'create' ? 'scopes.create' : 'scopes.manage';
    const scopeId = change.do === 'create' ? '*' : change.scopeId;
    if (!state.humanIds.includes(actor.userId) || !access.can({ may }, permission, scopeId)) return { ok: false, code: 'NOT_ALLOWED' };
    return this.commit(projectId, revision, change);
  }
}
