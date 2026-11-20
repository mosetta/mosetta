import type { IIdentityDelegatedAccess, IIdentityDelegationRequest, IIdentityPersonAccess, IIdentityRequestCaller, TAccessKind } from '@mosetta/identity';

export interface ISessionIdentity {
  readonly sub: string;
  readonly via: string;
  readonly login: string;
  readonly aud?: string;
  readonly email?: string;
  readonly name?: string;
}

export interface ISession extends ISessionIdentity {
  readonly iat: number;
  readonly exp: number;
}

/** Safe identity metadata; a person's project roles never change the selected credential kind. */
export interface IHostSession extends ISession {
  readonly kind: TAccessKind;
  readonly sessionId: string;
  readonly tokenId: string;
  readonly through: readonly string[];
}

/** A request-local port. It carries no Root implementation or registry dependency. */
export interface IHostIdentity {
  invitationCommand?(request: Request): Promise<Response>;
  delegate?(selection: IIdentityDelegationRequest): Promise<IIdentityDelegatedAccess>;
  caller(): Promise<IIdentityRequestCaller | null>;
  inward(request: Request): Promise<Request>;
  /** Only a selected browser cookie, never an explicit Authorization header. */
  browserSession(): Promise<IIdentityPersonAccess | null>;
  /** Personal operations require an interactive session, independently of project membership. */
  interactive(): Promise<IIdentityPersonAccess | null>;
}

export function hostSessionOf(caller: IIdentityPersonAccess | null): IHostSession | null {
  if (!caller) return null;
  const { proof, person } = caller;
  return {
    sub: person.id,
    via: person.via,
    login: person.login,
    iat: proof.issuedAt,
    exp: proof.expiresAt,
    kind: proof.kind,
    sessionId: proof.sessionId,
    tokenId: proof.tokenId,
    through: [...proof.via],
  };
}
