import type { TIdentityReply } from '../internal/internalAuth';
import type { IExecutionTarget } from '@mosetta/server/factoryGate';
import type { IRootSourceAdmission } from './sourcePolicyPort';
import type { IRootSourceInvocationProps } from './sourceBindings';

export interface IRootPlatformInvocationProps extends IRootSourceInvocationProps {
  readonly sourcePolicy: IRootSourceAdmission;
}

/** Private native host binding only. A module receives the invocation's fetch-only facade. */
export interface IRootPlatformAuthorityBinding {
  admit(target: IExecutionTarget): Promise<TIdentityReply<IRootSourceAdmission | null>>;
  check(bound: IRootSourceAdmission): Promise<TIdentityReply<IRootSourceAdmission>>;
  invoke(props: IRootPlatformInvocationProps, request: Request): Promise<Response>;
}
export interface IPlatformAuthorityEnv {
  readonly PLATFORM_CONTROL_AUTHORITY?: IRootPlatformAuthorityBinding;
}
