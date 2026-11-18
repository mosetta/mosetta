import type { IProjectAllowance, IOperationDefinition } from '@mosetta/identity/authorization';
import type { IIdentitySession, IIdentityGrant } from '@mosetta/identity';
import type { IResourceAuthorityCheck } from '../resources/model';

export type TInvitationCommand = { readonly do: 'list' }
  | { readonly do: 'create'; readonly revision: number; readonly roleIds: readonly string[] }
  | { readonly do: 'revoke'; readonly revision: number; readonly id: string };
export interface IInvitationShown {
  readonly id: string;
  readonly roleIds: readonly string[];
  readonly issuerId: string;
  readonly state: 'pending' | 'accepted' | 'revoked' | 'expired';
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}
export interface IInvitationList { readonly projectId: string; readonly revision: number; readonly invitations: readonly IInvitationShown[] }
export interface IInvitationView {
  readonly id: string;
  readonly projectId: string;
  readonly projectTitle: string;
  readonly revision: number;
  readonly receiverId: string;
  readonly roles: readonly { readonly id: string; readonly title: string }[];
  readonly state: IInvitationShown['state'];
}
export interface IInvitationAccept {
  readonly id: string;
  readonly revision: number;
  readonly receiverId: string;
}
export interface IInvitationOrigin {
  readonly session: IIdentitySession;
  readonly grants: readonly IIdentityGrant[];
}
/** Private authority data. Raw credentials and invitation secrets never belong here. */
export interface IInvitationAuthorityCheck {
  readonly check: IResourceAuthorityCheck;
  readonly ceiling: readonly IProjectAllowance[];
  readonly operations: readonly IOperationDefinition[];
  readonly origin: IInvitationOrigin;
}
export interface IInvitationChallenge {
  readonly projectId: string;
  readonly action: string;
  readonly input: string;
}
