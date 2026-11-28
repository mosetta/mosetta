import { AccessPolicy, ProjectAllowances, RolePolicy } from '@mosetta/server-action/access';
import type { IOperationDefinition } from '@mosetta/server-action/access';
import { ScopeFields } from './scopes';
import type { IScopeFields, TScopeWriteResult, IProjectScopesRegistry } from './scopes';
import type { IProjectRolesRegistry } from './roleRegistry';
import type { IRoleActor } from './roleChanges';

export type TScopeChange = { readonly do: 'create'; readonly fields: IScopeFields }
  | { readonly do: 'update'; readonly scopeId: string; readonly scopeRevision: number; readonly fields: IScopeFields };
export type TScopeMutationResult = TScopeWriteResult | { readonly ok: false; readonly code: 'NOT_ALLOWED' | 'INVALID_CHANGE' };

/** Checks current roles and commits scope display changes at that same authorization revision. */
export class ProjectScopeRegistry {
  constructor(private readonly registry: IProjectScopesRegistry & Pick<IProjectRolesRegistry, 'roleState'>,
    private readonly operations: readonly IOperationDefinition[]) {}

  static valid(change: TScopeChange): boolean {
    if (!change || typeof change !== 'object' || Array.isArray(change)) return false;
    const allowed = change.do === 'create' ? ['do', 'fields'] : change.do === 'update' ? ['do', 'fields', 'scopeId', 'scopeRevision'] : [];
    return allowed.length > 0 && allowed.every((key) => Object.hasOwn(change, key))
      && Object.keys(change).every((key) => allowed.includes(key)) && ScopeFields.of(change.fields) !== null
      && (change.do !== 'update' || ProjectAllowances.isId(change.scopeId) && Number.isSafeInteger(change.scopeRevision) && change.scopeRevision >= 1);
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
    return change.do === 'create' ? this.registry.createScope(projectId, change.fields, revision)
      : this.registry.updateScope(projectId, change.scopeId, change.scopeRevision, change.fields, revision);
  }
}
