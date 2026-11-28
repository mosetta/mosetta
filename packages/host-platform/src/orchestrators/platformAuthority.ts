import { IdentityError } from '@mosetta/identity';
import type { IExecutionTarget } from '@mosetta/server/factoryGate';
import type { IRootPlatformAuthorityBinding, IRootPlatformInvocationProps } from '../bridges/platformAuthorityPort';
import type { IRootSourceAdmission, IRootSourcePolicyPort } from '../bridges/sourcePolicyPort';
import { IdentityReplies, identityFailureResponse } from '../internal/internalAuth';
import type { TIdentityReply } from '../internal/internalAuth';
import { portablePlatformControlFetch } from './platformRuntime';
import type { IPortablePlatformRuntime } from './platformRuntime';

/** Private installation authority. Only a trusted host receives this port. */
export class PortablePlatformAuthority implements IRootPlatformAuthorityBinding {
  constructor(
    private readonly policies: () => IRootSourcePolicyPort | null | undefined,
    private readonly runtime: () => IPortablePlatformRuntime,
  ) {}

  admit(target: IExecutionTarget): Promise<TIdentityReply<IRootSourceAdmission | null>> {
    return IdentityReplies.capture(async () => {
      const policies = this.policies();
      if (!policies) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return policies.bind(target, 'platform');
    });
  }

  check(bound: IRootSourceAdmission): Promise<TIdentityReply<IRootSourceAdmission>> {
    return IdentityReplies.capture(async () => {
      const policies = this.policies();
      if (!policies || bound.slot !== 'platform') throw new IdentityError('FORBIDDEN');
      await policies.check(bound);
      return bound;
    });
  }

  async invoke(props: IRootPlatformInvocationProps, request: Request): Promise<Response> {
    try {
      return await portablePlatformControlFetch(request, props, this.runtime());
    } catch (error) {
      // safe: invocation exceptions are normalized into bounded HTTP failure responses
      return identityFailureResponse(error);
    }
  }
}
