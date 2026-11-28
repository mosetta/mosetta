import { IdentityError } from '@mosetta/identity';
import type { IIdentity } from '../model';
import type { ISqlDatabase } from '../sql';

/** A stable external provider ID, obtained by a trusted server for a verified OIDC subject. */
export interface IIdentityBootstrapReference {
  readonly provider: string;
  readonly subject: string;
}

/** An explicit operator plan names an existing person from the actual migrated installation. */
export interface IIdentityBootstrapMapping extends IIdentityBootstrapReference {
  readonly issuer: string;
  readonly personId: string;
}

interface IMappingRow {
  provider: string;
  provider_subject: string;
  person_id: string;
  bound_subject: string | null;
}

/** One-use links; only an exact verified issuer/subject pair can consume a confirmed mapping. */
export class SqlIdentityBootstrap {
  constructor(private readonly db: ISqlDatabase, private readonly now: () => string = () => new Date().toISOString()) {}

  private static text(value: unknown, max: number): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= max
      && ![...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
  }

  private static reference(value: IIdentityBootstrapReference): boolean {
    return !!value && typeof value === 'object' && SqlIdentityBootstrap.text(value.provider, 128)
      && SqlIdentityBootstrap.text(value.subject, 512);
  }

  /** Private operator port only. Conflicting plans abort the entire batch; existing exact rows stay unchanged. */
  async seed(mappings: readonly IIdentityBootstrapMapping[]): Promise<void> {
    if (!Array.isArray(mappings) || !mappings.length || mappings.length > 64
      || mappings.some((one: IIdentityBootstrapMapping) => !SqlIdentityBootstrap.reference(one) || !SqlIdentityBootstrap.text(one.issuer, 2048)
        || !SqlIdentityBootstrap.text(one.personId, 512))) throw new IdentityError('INVALID_REQUEST');
    const at = this.now();
    if (!SqlIdentityBootstrap.text(at, 64)) throw new IdentityError('INVALID_CONFIG');
    try {
      await this.db.batch(mappings.map((one: IIdentityBootstrapMapping) => this.db.prepare(
        'INSERT INTO identity_bootstrap (issuer, provider, provider_subject, person_id, created_at) '
        + 'SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM identity_bootstrap '
        + 'WHERE issuer = ? AND provider = ? AND provider_subject = ? AND person_id = ?)',
      ).bind(one.issuer, one.provider, one.subject, one.personId, at, one.issuer, one.provider, one.subject, one.personId)));
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  private static assertBindInput(identity: IIdentity, references: readonly IIdentityBootstrapReference[]): void {
    if (!identity || !SqlIdentityBootstrap.text(identity.issuer, 2048) || !SqlIdentityBootstrap.text(identity.subject, 512)
      || !SqlIdentityBootstrap.text(identity.login, 512) || !Array.isArray(references) || references.length > 128
      || references.some((one) => !SqlIdentityBootstrap.reference(one))) {
      throw new IdentityError('INVALID_REQUEST');
    }
  }

  /** A known exact pair is a normal sign-in only after all matching bootstrap constraints were checked. */
  async bind(identity: IIdentity, references: readonly IIdentityBootstrapReference[]): Promise<string | null> {
    SqlIdentityBootstrap.assertBindInput(identity, references);
    const at = this.now();
    if (!SqlIdentityBootstrap.text(at, 64)) throw new IdentityError('INVALID_CONFIG');
    try {
      const { results } = await this.db.prepare(
        'SELECT b.provider, b.provider_subject, b.person_id, b.bound_subject FROM identity_bootstrap b '
        + 'WHERE b.issuer = ? AND EXISTS (SELECT 1 FROM json_each(?) r '
        + 'WHERE json_extract(r.value, \'$.provider\') = b.provider AND json_extract(r.value, \'$.subject\') = b.provider_subject)',
      ).bind(identity.issuer, JSON.stringify(references)).all<IMappingRow>();
      if (!results.length) return null;
      if (results.length !== 1) throw new IdentityError('FORBIDDEN');
      const mapping = results[0];
      if (mapping.bound_subject !== null && mapping.bound_subject !== identity.subject) throw new IdentityError('FORBIDDEN');
      const tuple = [identity.issuer, mapping.provider, mapping.provider_subject];
      // The INSERT rechecks the selected mapping inside the transaction. A competing subject cannot
      // insert an identity after another invocation consumes it, even when both read the pending row.
      await this.db.batch([
        this.db.prepare(
          'INSERT INTO identities (user_id, issuer, subject, login, created_at, seen_at) '
          + 'SELECT person_id, issuer, ?, ?, ?, ? FROM identity_bootstrap '
          + 'WHERE issuer = ? AND provider = ? AND provider_subject = ? AND person_id = ? '
          + 'AND (bound_subject IS NULL OR bound_subject = ?) ON CONFLICT (issuer, subject) DO NOTHING',
        ).bind(identity.subject, identity.login, at, at, ...tuple, mapping.person_id, identity.subject),
        this.db.prepare(
          'UPDATE identity_bootstrap SET bound_subject = ?, bound_at = COALESCE(bound_at, ?) '
          + 'WHERE issuer = ? AND provider = ? AND provider_subject = ? AND person_id = ? '
          + 'AND (bound_subject IS NULL OR bound_subject = ?) '
          + 'AND EXISTS (SELECT 1 FROM identities WHERE issuer = ? AND subject = ? AND user_id = ?)',
        ).bind(identity.subject, at, ...tuple, mapping.person_id, identity.subject, identity.issuer, identity.subject, mapping.person_id),
      ]);
      const linked = await this.db.prepare(
        'SELECT b.person_id FROM identity_bootstrap b JOIN identities i ON i.issuer = b.issuer '
        + 'AND i.subject = b.bound_subject AND i.user_id = b.person_id '
        + 'WHERE b.issuer = ? AND b.provider = ? AND b.provider_subject = ? AND b.bound_subject = ?',
      ).bind(...tuple, identity.subject).first<{ person_id: string }>();
      if (!linked || linked.person_id !== mapping.person_id) throw new IdentityError('FORBIDDEN');
      return linked.person_id;
    } catch (error) {
      if (error instanceof IdentityError) throw error;
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
