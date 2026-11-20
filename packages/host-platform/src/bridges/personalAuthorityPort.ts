import type { IExecutionTarget } from '@mosetta/server/factoryGate';
import type { TIdentityReply } from '../internal/internalAuth';
import type { IRootSourceAdmission } from './sourcePolicyPort';
import type { IRootSourceInvocationProps } from './sourceBindings';

export interface IRootPersonalInvocationProps extends IRootSourceInvocationProps {
  readonly sourcePolicy: IRootSourceAdmission;
}

/** Trusted host-to-Root binding only. Never place this authority in an isolate env or HTTP route. */
export interface IRootPersonalAuthorityBinding {
  admit(target: IExecutionTarget): Promise<TIdentityReply<IRootSourceAdmission | null>>;
  check(bound: IRootSourceAdmission): Promise<TIdentityReply<IRootSourceAdmission>>;
  invoke(props: IRootPersonalInvocationProps, request: Request): Promise<Response>;
}

export interface IPersonalAuthorityEnv {
  readonly PERSONAL_MEMORY_AUTHORITY?: IRootPersonalAuthorityBinding;
}
