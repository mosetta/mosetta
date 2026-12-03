// The host's project-bound capabilities, keyed by the original person's stable ID.
import { AccessPolicy, COMMON_SCOPE } from '@mosetta/server-action/access';
import type { IProjectAllowance } from '@mosetta/server-action/access';

export type TPeople = ReadonlyMap<string, readonly IProjectAllowance[]>;

/** Explicit owner capabilities for a standalone host's configured project. */
export function namedPeople(ids: readonly string[], projectId = 'site'): TPeople {
  return new Map(ids.map((id) => [id, [{ projectId, permission: '*', scopeId: '*' }]]));
}

export const mayOf = (config: { readonly people: TPeople }, id: string): readonly IProjectAllowance[] => config.people.get(id) ?? [];
export const isMember = (config: { readonly people: TPeople }, id: string): boolean => mayOf(config, id).length > 0;

type TProjectPeople = { readonly people: TPeople; readonly projectId?: string | null; readonly scopeIds?: readonly string[] };

/** Project ownership is universal access in the presented caller's current ceiling. */
export function ownsHere(config: TProjectPeople, id: string): boolean {
  const projectId = config.projectId ?? 'site';
  return mayOf(config, id).some((one) => one.projectId === projectId && one.permission === '*' && one.scopeId === '*');
}

/** One actual scope or the project-wide target; never an unnamed resource. */
export function mayHere(...args: [config: TProjectPeople, id: string, permission: string, scopeId?: string]): boolean {
  const [config, id, permission, scopeId = '*'] = args;
  return new AccessPolicy(config.projectId ?? 'site', config.scopeIds ?? [COMMON_SCOPE]).can({ may: mayOf(config, id) }, permission, scopeId);
}

/** UI discovery only; the resource door must check its saved scope. */
export function maySomewhere(config: TProjectPeople, id: string, permission: string): boolean {
  return new AccessPolicy(config.projectId ?? 'site', config.scopeIds ?? [COMMON_SCOPE]).any({ may: mayOf(config, id) }, permission);
}
