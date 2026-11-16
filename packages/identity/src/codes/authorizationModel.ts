import type { IProjectAllowance } from '../authorization/policy';

export interface IIdentityConsentTemplate {
  readonly id: string;
  readonly name: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly may: readonly IProjectAllowance[];
}

export interface IIdentityConsentView {
  readonly personId: string;
  readonly sessionId: string;
  readonly templates: readonly IIdentityConsentTemplate[];
}

export interface IIdentityAuthorizationInput {
  readonly mode: 'browser' | 'program';
  readonly clientId: string;
  readonly redirectUri: string;
  readonly challenge: string;
  readonly state: string;
  readonly label: string;
  readonly resource?: string;
  readonly browserProjectId?: string;
}

export interface IIdentityAuthorizationRequest extends IIdentityAuthorizationInput {
  readonly hash: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly view: IIdentityConsentView | null;
}

export interface IIdentityAuthorizationRequests {
  create(request: IIdentityAuthorizationRequest): Promise<void>;
  read(hash: string, now: number): Promise<IIdentityAuthorizationRequest | null>;
  /** First view wins; a reload never enlarges the proposed ceiling or changes its person/family. */
  bind(hash: string, view: IIdentityConsentView, now: number): Promise<IIdentityAuthorizationRequest | null>;
  /** Atomic consumption by the same interactive person/family that saw the proposed permissions. */
  take(hash: string, personId: string, sessionId: string, now: number): Promise<IIdentityAuthorizationRequest | null>;
}
