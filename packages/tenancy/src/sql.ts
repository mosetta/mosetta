// The registry over SQL — Cloudflare D1 in production, anything with the same few calls elsewhere.
//
// The database is reached through `ISqlDatabase`: the slice of D1's API this adapter uses
// (`prepare().bind().first()/all()/run()`, `batch()` — a transaction). A D1 binding IS one; a
// node:sqlite database or a Postgres client becomes one through a thin wrapper.
//
// The SQL is the subset SQLite and Postgres share: `?` placeholders (a Postgres wrapper numbers
// them), `INSERT … SELECT … WHERE`, `ON CONFLICT … DO UPDATE/NOTHING`, text timestamps, ids made
// by the application. Nothing D1-specific. The schema is in ../migrations (plain SQL files).
import { asDisabledDistributions, asPublicOrigin, folded, limitOf, OWNER, projectPrefix, subdomainIssue, userIdOf } from './model';
import type {
  IIdentity,
  IMember,
  IMembership,
  IPaletteRecord,
  IProjectRecord,
  IProjectRole,
  IRoleGrant,
  IUserRecord,
  IUserRef,
  TProjectMode,
  TProjectStatus,
} from './model';
import type { ICreateProjectInput, IProjectRegistry, TCreateProjectResult } from './registry';
import type { IRegistryClock } from './memory';
import { ScopeFields } from './scopes';
import type { IProjectScope, IScopeFields, TScopeWriteResult } from './scopes';

export interface ISqlStatement {
  bind(...values: unknown[]): ISqlStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes?: number } }>;
}

export interface ISqlDatabase {
  prepare(sql: string): ISqlStatement;
  /** the statements in one transaction: all apply, or none */
  batch(statements: ISqlStatement[]): Promise<{ meta: { changes?: number } }[]>;
}

interface IScopeRow {
  project_id: string;
  id: string;
  title: string;
  description: string;
  revision: number;
  created_at: string;
}

function scopeOf(row: IScopeRow): IProjectScope {
  return { projectId: row.project_id, id: row.id, title: row.title, description: row.description, revision: row.revision, createdAt: row.created_at };
}

interface IProjectRow {
  id: string;
  subdomain: string;
  status: string;
  mode: string;
  storage_bucket: string | null;
  storage_prefix: string;
  created_at: string;
  public_origin: string | null;
  namespace: string | null;
  disabled_distributions: string | null;
}

interface IUserRow {
  id: string;
  via: string;
  login: string;
  project_limit: number | null;
  created_at: string;
}

const USER_COLUMNS = 'id, via, login, project_limit, created_at';

const PROJECT_COLUMNS = 'p.id, p.subdomain, p.status, p.mode, p.storage_bucket, p.storage_prefix, p.created_at, p.public_origin, p.namespace, p.disabled_distributions';

/** a project with the palettes attached to it: a row per palette (one with none when there is none) */
const PROJECT_WITH_PALETTES = `SELECT ${PROJECT_COLUMNS}, a.brand AS palette, a.served_by AS served_by FROM projects p LEFT JOIN palette_attachments a ON a.project_id = p.id`;
const PALETTE_ORDER = 'ORDER BY a.attached_at, a.brand';

interface IPaletteRow {
  brand: string;
  project_id: string;
  created_at: string;
}

/** the kept JSON list back as namespaces — anything unreadable reads as none */
function disabledOf(text: string | null): string[] {
  if (!text) return [];
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? asDisabledDistributions(parsed) ?? [] : [];
  } catch {
    return [];
  }
}

const projectOf = (row: IProjectRow): IProjectRecord => ({
  id: row.id,
  namespace: row.namespace ?? row.subdomain,
  subdomain: row.subdomain,
  status: row.status as TProjectStatus,
  mode: row.mode as TProjectMode,
  storage: { bucket: row.storage_bucket, prefix: row.storage_prefix },
  createdAt: row.created_at,
  publicOrigin: row.public_origin ?? null,
  disabledDistributions: disabledOf(row.disabled_distributions),
});

/** the rows of one project and its palettes as one record */
function projectWithPalettes(rows: (IProjectRow & { palette: string | null; served_by?: string | null })[]): IProjectRecord | null {
  if (!rows.length) return null;
  const attached = rows.filter((row): row is typeof row & { palette: string } => Boolean(row.palette));
  return { ...projectOf(rows[0]), palettes: attached.map((row) => row.palette), servedPalettes: attached.filter((row) => row.served_by).map((row) => row.palette) };
}

/** a role held, as a row keeps it: an empty scope is the whole site */
const grantOf = (row: { role: string; scope: string }): IRoleGrant => (row.scope ? { role: row.role, where: row.scope } : { role: row.role });

/** a kept JSON list of names back — anything unreadable reads as none */
function namesOf(text: string): string[] {
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed.filter((name): name is string => typeof name === 'string') : [];
  } catch {
    return [];
  }
}

const paletteOf = (row: IPaletteRow): IPaletteRecord => ({ brand: row.brand, projectId: row.project_id, createdAt: row.created_at });

const userOf = (row: IUserRow): IUserRecord => ({
  id: row.id,
  via: row.via,
  login: row.login,
  projectLimit: row.project_limit === null ? null : Number(row.project_limit),
  createdAt: row.created_at,
});

const changed = (result: { meta: { changes?: number } }): number => Number(result.meta.changes ?? 0);

/** a unique-constraint failure, whatever the engine calls it */
const isUniqueViolation = (e: unknown): boolean => /unique/i.test(String((e as Error)?.message ?? e));

export class SqlRegistry implements IProjectRegistry {
  private readonly now: () => string;

  private readonly newId: () => string;

  constructor(private readonly db: ISqlDatabase, { now = () => new Date().toISOString(), newId = () => crypto.randomUUID() }: IRegistryClock = {}) {
    this.now = now;
    this.newId = newId;
  }

  async bySubdomain(subdomain: string): Promise<IProjectRecord | null> {
    const { results } = await this.db.prepare(`${PROJECT_WITH_PALETTES} WHERE p.subdomain = ? ${PALETTE_ORDER}`).bind(subdomain).all<IProjectRow & { palette: string | null }>();
    return projectWithPalettes(results);
  }

  async byId(id: string): Promise<IProjectRecord | null> {
    const { results } = await this.db.prepare(`${PROJECT_WITH_PALETTES} WHERE p.id = ? ${PALETTE_ORDER}`).bind(id).all<IProjectRow & { palette: string | null }>();
    return projectWithPalettes(results);
  }

  async byNamespace(namespace: string): Promise<IProjectRecord | null> {
    const { results } = await this.db.prepare(`${PROJECT_WITH_PALETTES} WHERE COALESCE(p.namespace, p.subdomain) = ? ${PALETTE_ORDER}`).bind(namespace).all<IProjectRow & { palette: string | null }>();
    return projectWithPalettes(results);
  }

  async create(input: ICreateProjectInput): Promise<TCreateProjectResult> {
    const issue = subdomainIssue(input.subdomain);
    if (issue) return { ok: false, code: 'INVALID_SUBDOMAIN', message: issue };
    const owner = input.owner.id;
    const id = this.newId();
    const storage = input.storage ?? { bucket: null, prefix: projectPrefix(id) };
    const createdAt = this.now();
    const newcomer = limitOf(input.newcomerLimit);
    // ONE transaction: the project goes in only while its owner — a person the registry knows — owns
    // fewer projects than their limit (the newcomer's where nobody set one), the membership only if
    // the project went in, and a taken subdomain fails the unique constraint — rolling both back
    let results: { meta: { changes?: number } }[];
    try {
      results = await this.db.batch([
        this.db.prepare(
          'INSERT INTO projects (id, subdomain, namespace, status, mode, storage_bucket, storage_prefix, created_at) '
          + 'SELECT ?, ?, ?, ?, ?, ?, ?, ? '
          + 'WHERE EXISTS (SELECT 1 FROM users WHERE id = ?) '
          + 'AND (SELECT COUNT(*) FROM grants WHERE user_id = ? AND role = \'owner\') '
          + '< COALESCE((SELECT project_limit FROM users WHERE id = ?), ?)',
        ).bind(
          id, input.subdomain, input.namespace ?? input.subdomain, input.status ?? 'provisioning', input.mode ?? 'shared', storage.bucket, storage.prefix, createdAt,
          owner, owner, owner, newcomer,
        ),
        this.db.prepare('INSERT INTO grants (project_id, user_id, role, scope) SELECT id, ?, \'owner\', \'\' FROM projects WHERE id = ?')
          .bind(owner, id),
        this.db.prepare('INSERT INTO project_scopes (project_id, id, title, title_key, description, revision, created_at) SELECT id, \'common\', \'Common\', \'common\', \'\', 1, created_at FROM projects WHERE id = ?')
          .bind(id),
      ]);
    } catch (e) {
      if (isUniqueViolation(e)) return { ok: false, code: 'SUBDOMAIN_TAKEN', message: `${input.subdomain} is taken` };
      throw e;
    }
    if (changed(results[0]) === 0) {
      const user = await this.user(input.owner);
      return { ok: false, code: 'LIMIT_REACHED', message: user ? `${user.login} may own ${user.projectLimit ?? newcomer} project(s)` : 'nobody the platform knows — sign in again' };
    }
    return {
      ok: true,
      project: { id, subdomain: input.subdomain, namespace: input.namespace ?? input.subdomain, status: input.status ?? 'provisioning', mode: input.mode ?? 'shared', storage, createdAt, publicOrigin: null, disabledDistributions: [], palettes: [], servedPalettes: [] },
    };
  }

  async setStatus(id: string, status: TProjectStatus): Promise<boolean> {
    return changed(await this.db.prepare('UPDATE projects SET status = ? WHERE id = ?').bind(status, id).run()) > 0;
  }

  async remove(id: string): Promise<boolean> {
    const done = await this.db.batch([
      // its own palettes go with it, detached from every site first
      this.db.prepare('DELETE FROM palette_attachments WHERE project_id = ? OR brand IN (SELECT brand FROM tile_palettes WHERE project_id = ?)').bind(id, id),
      this.db.prepare('DELETE FROM tile_palettes WHERE project_id = ?').bind(id),
      this.db.prepare('DELETE FROM grants WHERE project_id = ?').bind(id),
      this.db.prepare('DELETE FROM project_roles WHERE project_id = ?').bind(id),
      this.db.prepare('DELETE FROM project_secrets WHERE project_id = ?').bind(id),
      this.db.prepare('DELETE FROM projects WHERE id = ?').bind(id),
    ]);
    return changed(done[done.length - 1]) > 0;
  }

  async setPublicOrigin(id: string, origin: string | null): Promise<boolean> {
    const value = origin === null ? null : asPublicOrigin(origin);
    if (origin !== null && value === null) return false;
    return changed(await this.db.prepare('UPDATE projects SET public_origin = ? WHERE id = ?').bind(value, id).run()) > 0;
  }

  async setDisabledDistributions(id: string, namespaces: readonly string[]): Promise<boolean> {
    const value = asDisabledDistributions(namespaces);
    if (value === null) return false;
    return changed(await this.db.prepare('UPDATE projects SET disabled_distributions = ? WHERE id = ?')
      .bind(value.length ? JSON.stringify(value) : null, id).run()) > 0;
  }

  async palette(brand: string): Promise<IPaletteRecord | null> {
    const row = await this.db.prepare('SELECT brand, project_id, created_at FROM tile_palettes WHERE brand = ?').bind(brand).first<IPaletteRow>();
    return row ? paletteOf(row) : null;
  }

  async ensureOwnPalette(projectId: string): Promise<IPaletteRecord | null> {
    const at = this.now();
    // ONE transaction: the palette named by the project's namespace, then its attachment to the
    // project — each only where it is not yet (the WHEREs also keep SQLite from reading ON CONFLICT
    // as a join constraint)
    await this.db.batch([
      this.db.prepare(
        'INSERT INTO tile_palettes (brand, project_id, created_at) SELECT COALESCE(namespace, subdomain), id, ? FROM projects WHERE id = ? '
        + 'ON CONFLICT (brand) DO NOTHING',
      ).bind(at, projectId),
      this.db.prepare(
        'INSERT INTO palette_attachments (project_id, brand, attached_at) SELECT p.id, t.brand, ? FROM projects p '
        + 'JOIN tile_palettes t ON t.project_id = p.id AND t.brand = COALESCE(p.namespace, p.subdomain) WHERE p.id = ? '
        + 'ON CONFLICT (project_id, brand) DO NOTHING',
      ).bind(at, projectId),
    ]);
    const row = await this.db.prepare(
      'SELECT t.brand, t.project_id, t.created_at FROM tile_palettes t JOIN projects p ON p.id = t.project_id '
      + 'WHERE p.id = ? AND t.brand = COALESCE(p.namespace, p.subdomain)',
    ).bind(projectId).first<IPaletteRow>();
    return row ? paletteOf(row) : null;
  }

  async attachServed(projectId: string, brand: string, servedBy: string): Promise<boolean> {
    // taken as a service where it was taken as code: the same attachment, served now
    const done = await this.db.prepare(
      'INSERT INTO palette_attachments (project_id, brand, attached_at, served_by) SELECT p.id, t.brand, ?, ? FROM projects p '
      + 'JOIN tile_palettes t ON t.brand = ? WHERE p.id = ? AND t.project_id <> p.id '
      + 'ON CONFLICT (project_id, brand) DO UPDATE SET served_by = excluded.served_by',
    ).bind(this.now(), servedBy, brand, projectId).run();
    return changed(done) > 0;
  }

  async detachServed(projectId: string, brand: string): Promise<void> {
    await this.db.prepare('DELETE FROM palette_attachments WHERE project_id = ? AND brand = ? AND served_by IS NOT NULL').bind(projectId, brand).run();
  }

  async listFor(user: IUserRef): Promise<IMembership[]> {
    const { results } = await this.db.prepare(
      `SELECT ${PROJECT_COLUMNS}, g.role, g.scope FROM grants g JOIN projects p ON p.id = g.project_id `
      + 'WHERE g.user_id = ? ORDER BY p.created_at DESC, p.subdomain, g.role, g.scope',
    ).bind(user.id).all<IProjectRow & { role: string; scope: string }>();
    // a row a role held: the project once, with every role the person holds there
    const byProject = new Map<string, { project: IProjectRecord; grants: IRoleGrant[] }>();
    for (const row of results) {
      const held = byProject.get(row.id) ?? { project: projectOf(row), grants: [] };
      held.grants.push(grantOf(row));
      byProject.set(row.id, held);
    }
    return [...byProject.values()];
  }

  async members(projectId: string): Promise<IMember[]> {
    const { results } = await this.db.prepare(
      'SELECT u.id, u.via, u.login, g.role, g.scope FROM grants g JOIN users u ON u.id = g.user_id WHERE g.project_id = ? ORDER BY u.via, u.login, u.id, g.role, g.scope',
    ).bind(projectId).all<{ id: string; via: string; login: string; role: string; scope: string }>();
    return results.map((row) => ({ user: { id: row.id, via: row.via, login: row.login }, ...grantOf(row) }));
  }

  async scopes(projectId: string): Promise<IProjectScope[]> {
    const { results } = await this.db.prepare('SELECT project_id, id, title, description, revision, created_at FROM project_scopes WHERE project_id = ?')
      .bind(projectId).all<IScopeRow>();
    return ScopeFields.sorted(results.map(scopeOf));
  }

  async scope(projectId: string, scopeId: string): Promise<IProjectScope | null> {
    const row = await this.db.prepare('SELECT project_id, id, title, description, revision, created_at FROM project_scopes WHERE project_id = ? AND id = ?')
      .bind(projectId, scopeId).first<IScopeRow>();
    return row ? scopeOf(row) : null;
  }

  async createScope(projectId: string, fields: IScopeFields): Promise<TScopeWriteResult> {
    const normalized = ScopeFields.of(fields);
    if (!normalized) return { ok: false, code: 'INVALID_SCOPE' };
    const id = ScopeFields.idOf(this.newId());
    const row = await this.db.prepare(
      'INSERT INTO project_scopes (project_id, id, title, title_key, description, revision, created_at) '
      + 'SELECT ?, ?, ?, ?, ?, 1, ? WHERE EXISTS (SELECT 1 FROM projects WHERE id = ?) '
      + 'ON CONFLICT DO NOTHING RETURNING project_id, id, title, description, revision, created_at',
    ).bind(projectId, id, normalized.title, normalized.key, normalized.description, this.now(), projectId).first<IScopeRow>();
    if (row) return { ok: true, scope: scopeOf(row) };
    if (!await this.byId(projectId)) return { ok: false, code: 'NO_PROJECT' };
    return { ok: false, code: await this.scope(projectId, id) ? 'CONFLICT' : 'TITLE_TAKEN' };
  }

  async updateScope(projectId: string, scopeId: string, revision: number, fields: IScopeFields): Promise<TScopeWriteResult> {
    const normalized = ScopeFields.of(fields);
    if (!normalized) return { ok: false, code: 'INVALID_SCOPE' };
    if (!Number.isSafeInteger(revision) || revision < 1) return { ok: false, code: 'CONFLICT' };
    try {
      const row = await this.db.prepare(
        'UPDATE project_scopes SET title = ?, title_key = ?, description = ?, revision = revision + 1 '
        + 'WHERE project_id = ? AND id = ? AND revision = ? '
        + 'RETURNING project_id, id, title, description, revision, created_at',
      ).bind(normalized.title, normalized.key, normalized.description, projectId, scopeId, revision).first<IScopeRow>();
      if (row) return { ok: true, scope: scopeOf(row) };
    } catch (error) {
      if (isUniqueViolation(error)) return { ok: false, code: 'TITLE_TAKEN' };
      throw error;
    }
    return { ok: false, code: await this.scope(projectId, scopeId) ? 'CONFLICT' : 'NOT_FOUND' };
  }

  async grant(projectId: string, user: IUserRef, role: string, where?: string): Promise<boolean> {
    // the owner's role is held whole
    if (role === OWNER && where) return false;
    // the WHERE both limits the insert to an existing project and a person the registry knows, and
    // keeps SQLite's parser from reading ON CONFLICT as a join constraint
    await this.db.prepare(
      'INSERT INTO grants (project_id, user_id, role, scope) SELECT ?, ?, ?, ? '
      + 'WHERE EXISTS (SELECT 1 FROM projects WHERE id = ?) AND EXISTS (SELECT 1 FROM users WHERE id = ?) '
      + 'ON CONFLICT (project_id, user_id, role, scope) DO NOTHING',
    ).bind(projectId, user.id, role, where ?? '', projectId, user.id).run();
    const held = await this.db.prepare('SELECT 1 AS held FROM grants WHERE project_id = ? AND user_id = ? AND role = ? AND scope = ?')
      .bind(projectId, user.id, role, where ?? '').first<{ held: number }>();
    return held !== null;
  }

  async revoke(projectId: string, user: IUserRef, role: string, where?: string): Promise<boolean> {
    // the last owner stays: a project always has one
    const result = await this.db.prepare(
      'DELETE FROM grants WHERE project_id = ? AND user_id = ? AND role = ? AND scope = ? '
      + 'AND (role <> \'owner\' OR (SELECT COUNT(*) FROM grants WHERE project_id = ? AND role = \'owner\') > 1)',
    ).bind(projectId, user.id, role, where ?? '', projectId).run();
    return changed(result) > 0;
  }

  async removeMember(projectId: string, user: IUserRef): Promise<boolean> {
    // the last owner stays: a project always has one
    const result = await this.db.prepare(
      'DELETE FROM grants WHERE project_id = ? AND user_id = ? '
      + 'AND (NOT EXISTS (SELECT 1 FROM grants WHERE project_id = ? AND user_id = ? AND role = \'owner\') '
      + 'OR (SELECT COUNT(*) FROM grants WHERE project_id = ? AND role = \'owner\') > 1)',
    ).bind(projectId, user.id, projectId, user.id, projectId).run();
    return changed(result) > 0;
  }

  async roles(projectId: string): Promise<IProjectRole[]> {
    const { results } = await this.db.prepare('SELECT name, permissions, includes FROM project_roles WHERE project_id = ? ORDER BY name')
      .bind(projectId).all<{ name: string; permissions: string; includes: string }>();
    return results.map((row) => ({ name: row.name, permissions: namesOf(row.permissions), includes: namesOf(row.includes) }));
  }

  async setRole(projectId: string, role: IProjectRole): Promise<boolean> {
    if (role.name === OWNER) return false;
    const result = await this.db.prepare(
      'INSERT INTO project_roles (project_id, name, permissions, includes) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM projects WHERE id = ?) '
      + 'ON CONFLICT (project_id, name) DO UPDATE SET permissions = excluded.permissions, includes = excluded.includes',
    ).bind(projectId, role.name, JSON.stringify(role.permissions), JSON.stringify(role.includes), projectId).run();
    return changed(result) > 0;
  }

  async removeRole(projectId: string, name: string): Promise<boolean> {
    if (name === OWNER) return false;
    // ONE transaction: the role, and what was held of it
    const done = await this.db.batch([
      this.db.prepare('DELETE FROM grants WHERE project_id = ? AND role = ? AND EXISTS (SELECT 1 FROM project_roles WHERE project_id = ? AND name = ?)').bind(projectId, name, projectId, name),
      this.db.prepare('DELETE FROM project_roles WHERE project_id = ? AND name = ?').bind(projectId, name),
    ]);
    return changed(done[1]) > 0;
  }

  async signIn(identity: IIdentity): Promise<IUserRecord> {
    const issuer = folded(identity.issuer);
    const login = folded(identity.login);
    const { subject } = identity;
    const at = this.now();
    const known = () => this.db.prepare('SELECT user_id, login FROM identities WHERE issuer = ? AND subject = ?')
      .bind(issuer, subject).first<{ user_id: string; login: string }>();
    let held = await known();
    if (!held) {
      try {
        // the one awaiting a first sign-in under this login: the provider's id for them is theirs now
        const taken = await this.db.prepare(
          'UPDATE identities SET subject = ? WHERE issuer = ? AND login = ? AND subject IS NULL '
          + 'AND user_id = (SELECT MIN(user_id) FROM identities WHERE issuer = ? AND login = ? AND subject IS NULL)',
        ).bind(subject, issuer, login, issuer, login).run();
        if (changed(taken) === 0) {
          // nobody: a new person, and how the provider knows them — together
          const id = userIdOf(this.newId());
          await this.db.batch([
            this.db.prepare('INSERT INTO users (id, via, login, project_limit, created_at) VALUES (?, ?, ?, NULL, ?)').bind(id, issuer, login, at),
            this.db.prepare('INSERT INTO identities (user_id, issuer, subject, login, created_at) VALUES (?, ?, ?, ?, ?)').bind(id, issuer, subject, login, at),
          ]);
        }
      } catch (e) {
        // the same sign-in arriving twice: the other one made the identity
        if (!isUniqueViolation(e)) throw e;
      }
      held = await known();
      if (!held) throw new Error(`the registry kept no identity for ${issuer}:${login}`);
    }
    // how they are called now, and that they came
    await this.db.batch([
      this.db.prepare('UPDATE identities SET login = ?, seen_at = ? WHERE issuer = ? AND subject = ?').bind(login, at, issuer, subject),
      this.db.prepare('UPDATE users SET via = ?, login = ? WHERE id = ?').bind(issuer, login, held.user_id),
    ]);
    return (await this.user({ id: held.user_id }))!;
  }

  async personAt(issuer: string, login: string): Promise<IUserRecord> {
    const at = folded(issuer);
    const name = folded(login);
    // whoever signed in under it last — else the one awaiting a first sign-in under it
    const held = () => this.db.prepare(
      'SELECT user_id FROM identities WHERE issuer = ? AND login = ? ORDER BY COALESCE(seen_at, \'\') DESC, created_at, user_id LIMIT 1',
    ).bind(at, name).first<{ user_id: string }>();
    let found = await held();
    if (!found) {
      const id = userIdOf(this.newId());
      const now = this.now();
      await this.db.batch([
        this.db.prepare('INSERT INTO users (id, via, login, project_limit, created_at) VALUES (?, ?, ?, NULL, ?)').bind(id, at, name, now),
        this.db.prepare('INSERT INTO identities (user_id, issuer, subject, login, created_at) VALUES (?, ?, NULL, ?, ?)').bind(id, at, name, now),
      ]);
      found = { user_id: id };
    }
    return (await this.user({ id: found.user_id }))!;
  }

  async user(user: IUserRef): Promise<IUserRecord | null> {
    const row = await this.db.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`).bind(user.id).first<IUserRow>();
    return row ? userOf(row) : null;
  }

  async setProjectLimit(user: IUserRef, limit: number): Promise<IUserRecord | null> {
    await this.db.prepare('UPDATE users SET project_limit = ? WHERE id = ?').bind(limitOf(limit), user.id).run();
    return this.user(user);
  }
}
