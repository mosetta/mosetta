import type { IOperationDefinition } from '@mosetta/server-action/access';
import { ProjectRoleChanges } from './roleChanges';
import type { IProjectRoleState, IRoleActor, TRoleChange, TRoleChangeResult } from './roleChanges';

/** The host-only storage port. Reads are authoritative; a commit is all-or-nothing at this revision. */
export interface IProjectRoleStore {
  read(projectId: string, candidates?: readonly string[]): Promise<IProjectRoleState | null>;
  commit(projectId: string, revision: number, next: IProjectRoleState): Promise<boolean>;
}

export type TRoleMutationResult = TRoleChangeResult
  | { readonly ok: false; readonly code: 'NO_PROJECT' | 'CONFLICT' };

/** Current role state is never served from a membership-list cache. */
export interface IProjectRolesRegistry {
  roleState(projectId: string, candidates?: readonly string[]): Promise<IProjectRoleState | null>;
  changeRoles(projectId: string, revision: number, actor: IRoleActor, change: TRoleChange, operations: readonly IOperationDefinition[]): Promise<TRoleMutationResult>;
}

/** All role writes go through the same current-state check and compare-and-swap. */
export class ProjectRoleRegistry {
  constructor(private readonly store: IProjectRoleStore, private readonly operations: readonly IOperationDefinition[]) {}

  async change(
    ...args: [projectId: string, revision: number, actor: IRoleActor, change: TRoleChange]
  ): Promise<TRoleMutationResult> {
    const [projectId, revision, actor, change] = args;
    if (!ProjectRoleChanges.validChange(change)) return { ok: false, code: 'INVALID_CHANGE' };
    if (!Number.isSafeInteger(revision) || revision < 1) return { ok: false, code: 'CONFLICT' };
    const candidates = [actor.userId, ...('userId' in change ? [change.userId] : [])];
    const state = await this.store.read(projectId, candidates);
    if (!state) return { ok: false, code: 'NO_PROJECT' };
    if (state.projectId !== projectId || state.revision !== revision) return { ok: false, code: 'CONFLICT' };
    const result = new ProjectRoleChanges(state, this.operations).plan(actor, change);
    if (!result.ok || !result.changed) return result;
    if (!await this.store.commit(projectId, revision, result.state)) return { ok: false, code: 'CONFLICT' };
    return result;
  }
}
