import { IdentityError } from '@mosetta/identity';
import type { IIdentityPrivatePort, TIdentityInvocationFactory } from '@mosetta/identity';
import { ProjectAllowances } from '@mosetta/server-action/access';
import type { ICallerFetch } from '@mosetta/server-action/core';
import type { IExecutionTarget, TRequestExecution } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { PersonalMemoryReleases } from './personalMemory';
import type { IPersonalMemoryAdmission } from './personalMemory';

export interface IHostInvocationIdentity {
  bindInvocation<T extends IIdentityPrivatePort>(
    create: TIdentityInvocationFactory<T>,
    options?: { readonly allowEditNavigation?: boolean },
  ): Promise<T | null>;
}

/** Private native entrypoint props. These data never come from a public request or module. */
export interface IRootSourceInvocationProps {
  readonly credential: string;
  readonly expiresAtMs: number;
  readonly projectId: string;
  readonly personId: string;
  readonly sessionId: string;
  readonly tokenId: string;
  readonly admission: IPersonalMemoryAdmission;
  readonly clientAddress?: string | null;
}

export interface IRootSourcePolicies {
  readonly personal?: () => PersonalMemoryReleases;
  readonly platform?: () => PersonalMemoryReleases;
  readonly content?: () => PersonalMemoryReleases;
}

/** Root-only finite admission for optional callback paths as well as direct native slots. */
export function admissionForSource(target: IExecutionTarget, policy?: () => PersonalMemoryReleases): IPersonalMemoryAdmission | null {
  if (!policy || !target.sourceUrl) return null;
  try {
    return policy().admit(target, target.sourceUrl);
  } catch (error) {
    if (error instanceof IdentityError && error.code === 'FORBIDDEN') return null;
    throw error;
  }
}

/** Compose after the ordinary host execution. No policy/entrypoint means explicit null bindings. */
export function sourceBindingsOf(
  ...args: [
    identity: IHostInvocationIdentity,
    projectId: string,
    policies: IRootSourcePolicies,
    ctx: IHostContext | undefined,
    clientIp?: (request: Request) => string | undefined,
  ]
): TRequestExecution {
  const [identity, projectId, policies, ctx, clientIp] = args;
  return async (request, target) => {
    const bind = async (name: 'PersonalMemory' | 'PlatformControl', policy: (() => PersonalMemoryReleases) | undefined, sessionOnly: boolean) => {
      const create = ctx?.exports?.[name];
      if (typeof create !== 'function') return null;
      const admission = admissionForSource(target, policy);
      if (admission && !ProjectAllowances.isId(projectId)) throw new IdentityError('INVALID_CONFIG');
      if (!admission) return null;
      return identity.bindInvocation((selected) => {
        if (sessionOnly && selected.proof.kind !== 'session') return null;
        if (selected.proof.expiresAt * 1000 <= Date.now()) throw new IdentityError('INVALID_PASS');
        // Recheck the event's current source policy after the awaited fresh identity read.
        const current = admissionForSource(target, policy);
        if (!current || current.mode !== admission.mode) throw new IdentityError('FORBIDDEN');
        const props: IRootSourceInvocationProps = { credential: selected.credential, expiresAtMs: selected.proof.expiresAt * 1000,
          projectId, personId: selected.person.id, sessionId: selected.proof.sessionId, tokenId: selected.proof.tokenId, admission: current,
          clientAddress: clientIp ? clientIp(request) ?? null : request.headers.get('cf-connecting-ip') };
        return (create as (options: { props: IRootSourceInvocationProps }) => ICallerFetch)({ props });
      });
    };
    const personal = await bind('PersonalMemory', policies.personal, true);
    const platform = await bind('PlatformControl', policies.platform, false);
    return { request, personal, platform };
  };
}
