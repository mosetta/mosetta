import { AccessPassPolicy, IdentityError, IdentitySecrets } from '@mosetta/identity';
import type { ISqlDatabase, ISqlStatement } from '@mosetta/tenancy';
import { constantTimeEqual } from '../http/signInPolicy';

export type TLocalPasswordDeriver = (password: string, salt: string) => Promise<string>;

interface IPendingOwner {
  readonly id: string;
  readonly email: string;
  readonly source: IVerifier | { issuer: string; subject: string };
}

interface IVerifier {
  readonly salt: string;
  readonly scrypt_hash: string;
}

export interface ILocalProof {
  readonly email: string;
  readonly person_id: string;
  readonly salt: string;
}

const NOW = 'CAST(strftime(\'%s\',\'now\') AS INTEGER)';
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS local_credentials (
    person_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    email TEXT NOT NULL UNIQUE,
    salt TEXT NOT NULL CHECK (length(salt) = 43),
    scrypt_hash TEXT NOT NULL CHECK (length(scrypt_hash) = 64),
    invitation_hash TEXT UNIQUE
  )`,
  `CREATE TABLE IF NOT EXISTS local_sign_in_limits (
    digest TEXT PRIMARY KEY, attempts INTEGER NOT NULL, expires_at INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS local_limit_expiry ON local_sign_in_limits(expires_at)',
];

// Registering a local identity never assigns project roles. The normal /invite confirmation
// still checks the complete grant chain, current project authority and access revision.
const INVITED = `EXISTS (
  SELECT 1 FROM project_invitations i
  JOIN identity_sessions s ON s.id = i.issuer_session_id AND s.person_id = i.issuer_id
  JOIN projects p ON p.id = i.project_id AND p.ready = 1 AND p.status = 'active'
  WHERE i.secret_hash = ? AND i.state = 'pending'
    AND i.expires_at_ms > CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
    AND s.revoked_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM json_each(i.origin_json, '$.origin.grants') old
      LEFT JOIN identity_grants g ON g.id = json_extract(old.value, '$.id')
      WHERE g.id IS NULL OR g.revoked_at IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM local_credentials c WHERE c.invitation_hash = i.secret_hash)
)`;

function normalizeEmail(raw: string): string {
  const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!AccessPassPolicy.text(email, 254) || !/^[^@\s]+@[^@\s]+$/.test(email)) throw new IdentityError('INVALID_REQUEST');
  return email;
}

function personId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return 'u_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** SQL-backed local credentials and explicit installation owner provisioning. */
export class LocalCredentials {
  constructor(
    private readonly db: ISqlDatabase,
    private readonly derive: TLocalPasswordDeriver,
  ) {}

  /** Idempotent extension of the registry schema, installed only by hosts using local accounts. */
  async migrate(): Promise<void> {
    await this.db.batch(SCHEMA.map((sql) => this.db.prepare(sql)));
  }

  static validate(email: string, password: string): void {
    normalizeEmail(email);
    if (typeof password !== 'string' || password.length < 12 || password.length > 256) {
      throw new IdentityError('INVALID_REQUEST');
    }
  }

  private async verifier(email: string, password: string): Promise<IVerifier> {
    LocalCredentials.validate(email, password);
    const salt = IdentitySecrets.random();
    const hash = await this.derive(password, salt);
    if (!IdentitySecrets.isHash(hash)) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return { salt, scrypt_hash: hash };
  }

  private identity(id: string, pair: { issuer: string; subject: string }, at: string): ISqlStatement {
    return this.db.prepare(`INSERT INTO identities (user_id,issuer,subject,login,created_at)
      SELECT id, ?, ?, login, ? FROM users WHERE id = ?`).bind(pair.issuer, pair.subject, at, id);
  }

  private store(id: string, verifier: IVerifier, invitation: string | null): ISqlStatement {
    return this.db.prepare(`INSERT INTO local_credentials (person_id,email,salt,scrypt_hash,invitation_hash)
      SELECT id, login, ?, ?, ? FROM users WHERE id = ?`).bind(verifier.salt, verifier.scrypt_hash, invitation, id);
  }

  /** Persist this intent before installation so a power cut can resume without a raw password. */
  async prepareOwner(email: string, login: string | { issuer: string; subject: string }): Promise<IPendingOwner> {
    if (typeof login !== 'string') LocalCredentials.checkOidc(login.issuer, login.subject);
    const source = typeof login === 'string' ? await this.verifier(email, login) : login;
    return { id: personId(), email: normalizeEmail(email), source };
  }

  async installOwner({ id, email, source }: IPendingOwner): Promise<string> {
    // Only the original random installation ID can resume a committed registration.
    const existing = await this.db.prepare('SELECT id FROM users WHERE id = ? AND login = ?').bind(id, email).first();
    if (existing) return id;
    const at = new Date().toISOString();
    const { issuer, subject } = 'issuer' in source ? source : { issuer: 'local', subject: id };
    const statements = [
      this.db.prepare(`INSERT INTO users (id,via,login,project_limit,created_at)
        SELECT ?, ?, ?, 50, ? WHERE NOT EXISTS (SELECT 1 FROM users)`).bind(id, issuer, normalizeEmail(email), at),
      this.identity(id, { issuer, subject }, at),
      this.db.prepare(`INSERT INTO grants (project_id,user_id,role_id)
        SELECT r.project_id, u.id, r.id FROM project_roles r, users u WHERE r.id = 'owner' AND u.id = ?`).bind(id),
    ];
    if ('salt' in source) statements.push(this.store(id, source, null));
    const [result] = await this.db.batch(statements);
    if (result.meta.changes !== 1) throw new IdentityError('FORBIDDEN');
    return id;
  }

  async createOwner(email: string, password: string): Promise<string> {
    return this.installOwner(await this.prepareOwner(email, password));
  }

  private static checkOidc(issuer: string, subject: string): void {
    if (!AccessPassPolicy.text(subject, 512) || !AccessPassPolicy.text(issuer, 2048) || !URL.canParse(issuer)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const url = new URL(issuer);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))
      || url.username || url.password || url.search || url.hash) {
      throw new IdentityError('INVALID_REQUEST');
    }
  }

  async createOidcOwner(email: string, issuer: string, subject: string): Promise<string> {
    return this.installOwner(await this.prepareOwner(email, { issuer, subject }));
  }

  /** Trusted operator only. Never infer ownership of an OIDC subject from a display email. */
  async linkOidc(email: string, issuer: string, subject: string): Promise<void> {
    LocalCredentials.checkOidc(issuer, subject);
    const result = await this.db.prepare(`INSERT INTO identities (user_id,issuer,subject,login,created_at)
      SELECT person_id, ?, ?, email, ? FROM local_credentials WHERE email = ?
      ON CONFLICT(issuer,subject) DO NOTHING`).bind(issuer, subject, new Date().toISOString(), normalizeEmail(email)).run();
    if (result.meta.changes !== 1) throw new IdentityError('FORBIDDEN');
  }

  async resetPassword(raw: string, password: string): Promise<void> {
    const email = normalizeEmail(raw);
    const verifier = await this.verifier(email, password);
    const [changed] = await this.db.batch([
      this.db.prepare('UPDATE local_credentials SET salt = ?, scrypt_hash = ? WHERE email = ?')
        .bind(verifier.salt, verifier.scrypt_hash, email),
      this.db.prepare(`UPDATE identity_sessions SET revoked_at = ${NOW} WHERE revoked_at IS NULL
        AND person_id = (SELECT person_id FROM local_credentials WHERE email = ?)`).bind(email),
      this.db.prepare('DELETE FROM local_sign_in_limits WHERE digest = ?').bind(await IdentitySecrets.hash('email:' + email)),
    ]);
    if (changed.meta.changes !== 1) throw new IdentityError('INVALID_REQUEST');
  }

  /** Charge the trusted client address first to bound the number of email rows per source. */
  async allowAttempt(ip: string, email: string): Promise<boolean> {
    const reserve = `INSERT INTO local_sign_in_limits (digest,attempts,expires_at) VALUES (?,1,${NOW} + 300)
      ON CONFLICT(digest) DO UPDATE SET attempts = attempts + 1 WHERE attempts < ?`;
    const [address, account] = await Promise.all([
      IdentitySecrets.hash('ip:' + ip), IdentitySecrets.hash('email:' + normalizeEmail(email)),
    ]);
    const result = await this.db.batch([
      this.db.prepare(`DELETE FROM local_sign_in_limits WHERE expires_at <= ${NOW}`),
      this.db.prepare(reserve).bind(address, 40),
      this.db.prepare(`INSERT INTO local_sign_in_limits (digest,attempts,expires_at)
        SELECT ?,1,${NOW} + 300 WHERE changes() = 1
        ON CONFLICT(digest) DO UPDATE SET attempts = attempts + 1 WHERE attempts < 8`).bind(account),
    ]);
    return result[1].meta.changes === 1 && result[2].meta.changes === 1;
  }

  async verify(raw: string, password: string): Promise<ILocalProof> {
    const email = normalizeEmail(raw);
    if (typeof password !== 'string' || password.length > 256) throw new IdentityError('INVALID_REQUEST');
    const row = await this.db.prepare('SELECT person_id,salt,scrypt_hash FROM local_credentials WHERE email = ?')
      .bind(email).first<IVerifier & { person_id: string }>();
    // Pay the same scrypt cost even for an unknown account.
    const hash = await this.derive(password, row?.salt ?? IdentitySecrets.random());
    if (!constantTimeEqual(hash, row?.scrypt_hash ?? '0'.repeat(64)) || !row) throw new IdentityError('INVALID_SIGN_IN');
    return { email, person_id: row.person_id, salt: row.salt };
  }

  /** A concurrent password reset must also invalidate logins still computing the old hash. */
  async assertCurrent(proof: ILocalProof): Promise<void> {
    // A write reaches the primary even on a host with a local read replica.
    const [seen] = await this.db.batch([
      this.db.prepare(`UPDATE identities SET seen_at = ? WHERE issuer = 'local' AND user_id = ?
        AND EXISTS (SELECT 1 FROM local_credentials WHERE person_id = identities.user_id AND salt = ?)`)
        .bind(new Date().toISOString(), proof.person_id, proof.salt),
      this.db.prepare('UPDATE users SET via = \'local\', login = ? WHERE id = ? AND changes() = 1')
        .bind(proof.email, proof.person_id),
      this.db.prepare('DELETE FROM local_sign_in_limits WHERE digest = ? AND changes() = 1')
        .bind(await IdentitySecrets.hash('email:' + proof.email)),
    ]);
    if (seen.meta.changes !== 1) throw new IdentityError('INVALID_SIGN_IN');
  }

  async canRegister(secret: string): Promise<boolean> {
    return !!await this.db.prepare('SELECT 1 WHERE ' + INVITED).bind(await IdentitySecrets.hash(secret)).first();
  }

  async register(secret: string, raw: string, password: string): Promise<ILocalProof> {
    const email = normalizeEmail(raw);
    const invitation = await IdentitySecrets.hash(secret);
    const verifier = await this.verifier(email, password);
    const id = personId();
    const at = new Date().toISOString();
    const [created] = await this.db.batch([
      this.db.prepare(`INSERT INTO users (id,via,login,project_limit,created_at)
        SELECT ?, 'local', ?, 0, ? WHERE ${INVITED}
        AND NOT EXISTS (SELECT 1 FROM local_credentials WHERE email = ?)`).bind(id, email, at, invitation, email),
      this.identity(id, { issuer: 'local', subject: id }, at),
      this.store(id, verifier, invitation),
    ]);
    if (created.meta.changes !== 1) throw new IdentityError('FORBIDDEN');
    return { email, person_id: id, salt: verifier.salt };
  }
}
