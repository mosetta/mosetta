// The registry over SQL — Cloudflare D1 in production, anything with the same few calls elsewhere.
//
// The database is reached through `ISqlDatabase`: the slice of D1's API this adapter uses
// (`prepare().bind().first()/all()/run()`, `batch()` — a transaction). A D1 binding IS one; a
// node:sqlite database or a Postgres client becomes one through a thin wrapper.
//
// The SQL is the subset SQLite and Postgres share: `?` placeholders (a Postgres wrapper numbers
// them), `INSERT … SELECT … WHERE`, `ON CONFLICT … DO UPDATE/NOTHING`, text timestamps, ids made
// by the application. Nothing D1-specific. The schema is in ../migrations (plain SQL files).
import { asDisabledDistributions, asPublicOrigin, normalizeUser, projectPrefix, subdomainIssue } from './model';
import type {
  IMember,
  IMembership,
  IProjectRecord,
  IUserRecord,
  IUserRef,
  TProjectMode,
  TProjectStatus,
  TRole,
} from './model';
import type { ICreateProjectInput, IProjectRegistry, TCreateProjectResult } from './registry';
import type { IRegistryClock } from './memory';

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
  via: string;
  login: string;
  project_limit: number;
  created_at: string;
}

const PROJECT_COLUMNS = 'p.id, p.subdomain, p.status, p.mode, p.storage_bucket, p.storage_prefix, p.created_at, p.public_origin, p.namespace, p.disabled_distributions';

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

const userOf = (row: IUserRow): IUserRecord => ({
  via: row.via,
  login: row.login,
  projectLimit: Number(row.project_limit),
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
    const row = await this.db.prepare(`SELECT ${PROJECT_COLUMNS} FROM projects p WHERE p.subdomain = ?`).bind(subdomain).first<IProjectRow>();
    return row ? projectOf(row) : null;
  }

  async byId(id: string): Promise<IProjectRecord | null> {
    const row = await this.db.prepare(`SELECT ${PROJECT_COLUMNS} FROM projects p WHERE p.id = ?`).bind(id).first<IProjectRow>();
    return row ? projectOf(row) : null;
  }

  async create(input: ICreateProjectInput): Promise<TCreateProjectResult> {
    const issue = subdomainIssue(input.subdomain);
    if (issue) return { ok: false, code: 'INVALID_SUBDOMAIN', message: issue };
    const owner = normalizeUser(input.owner);
    const id = this.newId();
    const storage = input.storage ?? { bucket: null, prefix: projectPrefix(id) };
    const createdAt = this.now();
    // ONE transaction: the project goes in only while its owner owns fewer projects than their
    // limit (an unknown person's limit is 0), the membership only if the project went in, and a
    // taken subdomain fails the unique constraint — rolling both back
    let results: { meta: { changes?: number } }[];
    try {
      results = await this.db.batch([
        this.db.prepare(
          'INSERT INTO projects (id, subdomain, namespace, status, mode, storage_bucket, storage_prefix, created_at) '
          + 'SELECT ?, ?, ?, ?, ?, ?, ?, ? '
          + 'WHERE (SELECT COUNT(*) FROM members WHERE via = ? AND login = ? AND role = \'owner\') '
          + '< COALESCE((SELECT project_limit FROM users WHERE via = ? AND login = ?), 0)',
        ).bind(
          id, input.subdomain, input.namespace ?? input.subdomain, input.status ?? 'provisioning', input.mode ?? 'shared', storage.bucket, storage.prefix, createdAt,
          owner.via, owner.login, owner.via, owner.login,
        ),
        this.db.prepare('INSERT INTO members (project_id, via, login, role) SELECT id, ?, ?, \'owner\' FROM projects WHERE id = ?')
          .bind(owner.via, owner.login, id),
      ]);
    } catch (e) {
      if (isUniqueViolation(e)) return { ok: false, code: 'SUBDOMAIN_TAKEN', message: `${input.subdomain} is taken` };
      throw e;
    }
    if (changed(results[0]) === 0) {
      const user = await this.user(owner);
      return { ok: false, code: 'LIMIT_REACHED', message: `${owner.login} may own ${user?.projectLimit ?? 0} project(s)` };
    }
    return {
      ok: true,
      project: { id, subdomain: input.subdomain, namespace: input.namespace ?? input.subdomain, status: input.status ?? 'provisioning', mode: input.mode ?? 'shared', storage, createdAt, publicOrigin: null, disabledDistributions: [] },
    };
  }

  async setStatus(id: string, status: TProjectStatus): Promise<boolean> {
    return changed(await this.db.prepare('UPDATE projects SET status = ? WHERE id = ?').bind(status, id).run()) > 0;
  }

  async remove(id: string): Promise<boolean> {
    const [, , project] = await this.db.batch([
      this.db.prepare('DELETE FROM members WHERE project_id = ?').bind(id),
      this.db.prepare('DELETE FROM project_secrets WHERE project_id = ?').bind(id),
      this.db.prepare('DELETE FROM projects WHERE id = ?').bind(id),
    ]);
    return changed(project) > 0;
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

  async listFor(user: IUserRef): Promise<IMembership[]> {
    const { via, login } = normalizeUser(user);
    const { results } = await this.db.prepare(
      `SELECT ${PROJECT_COLUMNS}, m.role FROM members m JOIN projects p ON p.id = m.project_id `
      + 'WHERE m.via = ? AND m.login = ? ORDER BY p.created_at DESC, p.subdomain',
    ).bind(via, login).all<IProjectRow & { role: string }>();
    return results.map((row) => ({ project: projectOf(row), role: row.role as TRole }));
  }

  async members(projectId: string): Promise<IMember[]> {
    const { results } = await this.db.prepare('SELECT via, login, role FROM members WHERE project_id = ? ORDER BY via, login')
      .bind(projectId).all<{ via: string; login: string; role: string }>();
    return results.map((row) => ({ user: { via: row.via, login: row.login }, role: row.role as TRole }));
  }

  async setMember(projectId: string, user: IUserRef, role: TRole): Promise<boolean> {
    const { via, login } = normalizeUser(user);
    // the WHERE both limits the insert to an existing project and keeps SQLite's parser from
    // reading ON CONFLICT as a join constraint
    const result = await this.db.prepare(
      'INSERT INTO members (project_id, via, login, role) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM projects WHERE id = ?) '
      + 'ON CONFLICT (project_id, via, login) DO UPDATE SET role = excluded.role',
    ).bind(projectId, via, login, role, projectId).run();
    return changed(result) > 0;
  }

  async removeMember(projectId: string, user: IUserRef): Promise<boolean> {
    const { via, login } = normalizeUser(user);
    // the last owner stays: a project always has one
    const result = await this.db.prepare(
      'DELETE FROM members WHERE project_id = ? AND via = ? AND login = ? '
      + 'AND (role <> \'owner\' OR (SELECT COUNT(*) FROM members WHERE project_id = ? AND role = \'owner\') > 1)',
    ).bind(projectId, via, login, projectId).run();
    return changed(result) > 0;
  }

  async ensureUser(user: IUserRef): Promise<IUserRecord> {
    const { via, login } = normalizeUser(user);
    await this.db.prepare('INSERT INTO users (via, login, project_limit, created_at) VALUES (?, ?, 0, ?) ON CONFLICT (via, login) DO NOTHING')
      .bind(via, login, this.now()).run();
    return (await this.user({ via, login }))!;
  }

  async user(user: IUserRef): Promise<IUserRecord | null> {
    const { via, login } = normalizeUser(user);
    const row = await this.db.prepare('SELECT via, login, project_limit, created_at FROM users WHERE via = ? AND login = ?')
      .bind(via, login).first<IUserRow>();
    return row ? userOf(row) : null;
  }

  async setProjectLimit(user: IUserRef, limit: number): Promise<IUserRecord> {
    const { via, login } = normalizeUser(user);
    await this.db.prepare(
      'INSERT INTO users (via, login, project_limit, created_at) VALUES (?, ?, ?, ?) '
      + 'ON CONFLICT (via, login) DO UPDATE SET project_limit = excluded.project_limit',
    ).bind(via, login, Math.max(0, Math.floor(limit)), this.now()).run();
    return (await this.user({ via, login }))!;
  }
}
