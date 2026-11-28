import { IdentityError } from '@mosetta/identity';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { IdentityReplies } from '../internal/internalAuth';
import { PersonalMemoryReleases } from '../bridges/personalMemory';
import { personalExecutionOf } from './personalExecution';
import type { IPersonalInvocationIdentity, IRootPersonalInvocationProps, TPersonalExecution } from './personalExecution';
import type { IRootPersonalAuthorityBinding } from '../bridges/personalAuthorityPort';
import type { IRootSourcePolicyPort } from '../bridges/sourcePolicyPort';

/** Pure-host adapter: Root policy and identity calls stay on private installation bindings. */
export function personalAttachmentOf(
  ...args: [
    identity: IPersonalInvocationIdentity,
    projectId: string,
    authority: IRootPersonalAuthorityBinding | undefined,
    ctx: IHostContext | undefined,
    clientIp?: (request: Request) => string | undefined,
  ]
): TPersonalExecution | undefined {
  const [identity, projectId, authority, ctx, clientIp] = args;
  if (!authority) return undefined;
  const policies: IRootSourcePolicyPort = {
    bind: async (target, slot)=>slot === 'personal' ? IdentityReplies.value(await authority.admit(target)) : null,
    check: async (bound)=>{
      const checked = IdentityReplies.value(await authority.check(bound));
      const source = checked.admission.source;
      if (!source.integrity || source.store !== 'provider-private') throw new IdentityError('FORBIDDEN');
      // Root just confirmed this exact tuple through a native private channel, not JSON/HTTP.
      return new PersonalMemoryReleases([{ moduleId: checked.admission.moduleId, path: source.path,
        ...(source.provider === undefined ? {} : { provider: source.provider }), integrity: source.integrity, sourceUrl: checked.admission.sourceUrl }]);
    },
  };
  return personalExecutionOf(identity, projectId, policies, ctx, clientIp);
}
export function personalAuthorityFetch(request: Request, authority: IRootPersonalAuthorityBinding | undefined, props: IRootPersonalInvocationProps): Promise<Response> {
  if (!authority) throw new IdentityError('IDENTITY_UNAVAILABLE');
  return authority.invoke(props, request);
}
