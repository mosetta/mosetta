import { ALL_SCOPES, COMMON_SCOPE } from '@mosetta/server-action/access';
import type { ICaller } from '@mosetta/server-action/server';

export interface ICallerPermissionInput {
  readonly permission: string;
  readonly scopeId?: string;
}

export interface IAuthenticatedCallerOptions {
  readonly id?: string;
  readonly login?: string;
  readonly via?: string;
  readonly projectId?: string;
  readonly permissions?: readonly (string | ICallerPermissionInput)[];
  readonly claims?: Readonly<Record<string, unknown>>;
}

/** Returns an anonymous (`null`) caller for testing unauthenticated access (`401`). */
export function anonymousCaller(): null {
  return null;
}

/**
 * Builds a host-vouched caller with optional project-scoped permissions (`may`)
 * compatible with `AccessPolicy.can()` from `@mosetta/server-action/access`.
 */
export function authenticatedCaller(options: IAuthenticatedCallerOptions = {}): ICaller {
  const projectId = options.projectId ?? 'test-project';
  const may = (options.permissions ?? []).map((entry) => {
    if (typeof entry === 'string') {
      return { projectId, permission: entry, scopeId: COMMON_SCOPE };
    }
    return { projectId, permission: entry.permission, scopeId: entry.scopeId ?? ALL_SCOPES };
  });
  return {
    id: options.id ?? 'user-1',
    login: options.login ?? 'tester',
    via: options.via ?? 'session',
    may,
    ...(options.claims ?? {}),
  };
}
