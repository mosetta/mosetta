import type { IOidcIdentity } from '@mosetta/identity';
import type { IIdentityBootstrapReference, IUserRecord, SqlIdentityBootstrap, SqlRegistry } from '@mosetta/tenancy';

/** Implemented only by trusted server adapters; request headers cannot assert these identities. */
export interface IVerifiedProviderIdentities {
  read(identity: IOidcIdentity): Promise<readonly IIdentityBootstrapReference[]>;
}

/** Default pure-OIDC adapter: relies solely on standard OIDC (issuer, subject) without external API calls. */
export class NoopProviderIdentities implements IVerifiedProviderIdentities {
  read(): Promise<readonly IIdentityBootstrapReference[]> {
    return Promise.resolve([]);
  }
}

/** A required sign-in port prevents provider-read failures from falling through to account creation. */
export class VerifiedOidcPeople {
  constructor(
    private readonly identities: IVerifiedProviderIdentities,
    private readonly bootstrap: SqlIdentityBootstrap,
    private readonly people: Pick<SqlRegistry, 'signIn'>,
  ) {}

  async signIn(identity: IOidcIdentity): Promise<IUserRecord> {
    const references = await this.identities.read(identity);
    const person = { issuer: identity.issuer, subject: identity.subject, login: identity.name ?? identity.email ?? identity.subject };
    await this.bootstrap.bind(person, references);
    // A consumed mapping has already installed this exact pair. A nonmatching identity is a new
    // person with no inherited grants; the registry never looks up display names or email.
    return this.people.signIn(person);
  }
}
