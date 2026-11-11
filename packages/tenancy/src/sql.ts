// The registry over SQL — Cloudflare D1 in production, anything with the same few calls elsewhere.
//
// The database is reached through `ISqlDatabase`: the slice of D1's API this adapter uses
// (`prepare().bind().first()/all()/run()`, `batch()` — a transaction). A D1 binding IS one; a
// node:sqlite database or a Postgres client becomes one through a thin wrapper.
//
// The SQL is the subset SQLite and Postgres share: `?` placeholders (a Postgres wrapper numbers
// them), `INSERT … SELECT … WHERE`, `ON CONFLICT … DO UPDATE/NOTHING`, text timestamps, ids made
// by the application. Nothing D1-specific. The schema is in ../migrations (plain SQL files).
import { asDisabledDistributions, asIconAddress, asPublicOrigin, limitOf, normalizeUser, projectPrefix, subdomainIssue } from './model';
import type {
  IMember,
  IMembership,
  IPaletteRecord,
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
  icon: string | null;
  namespace: string | null;
  disabled_distributions: string | null;
}

interface IUserRow {
  via: string;
  login: string;
  project_limit: number;
  created_at: string;
}

const PROJECT_COLUMNS = 'p.id, p.subdomain, p.status, p.mode, p.storage_bucket, p.storage_prefix, p.created_at, p.public_origin, p.icon, p.namespace, p.disabled_distributions';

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
  icon: row.icon ?? null,
  disabledDistributions: disabledOf(row.disabled_distributions),
});

/** the rows of one project and its palettes as one record */
function projectWithPalettes(rows: (IProjectRow & { palette: string | null; served_by?: string | null })[]): IProjectRecord | null {
  if (!rows.length) return null;
  const attached = rows.filter((row): row is typeof row & { palette: string } => Boolean(row.palette));
  return { ...projectOf(rows[0]), palettes: attached.map((row) => row.palette), servedPalettes: attached.filter((row) => row.served_by).map((row) => row.palette) };
}

const paletteOf = (row: IPaletteRow): IPaletteRecord => ({ brand: row.brand, projectId: row.project_id, createdAt: row.created_at });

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
    const owner = normalizeUser(input.owner);
    const id = this.newId();
    const storage = input.storage ?? { bucket: null, prefix: projectPrefix(id) };
    const createdAt = this.now();
    const newcomer = limitOf(input.newcomerLimit);
    // ONE transaction: the project goes in only while its owner owns fewer projects than their
    // limit (an unknown person's is the newcomer's), the membership only if the project went in, and a
    // taken subdomain fails the unique constraint — rolling both back
    let results: { meta: { changes?: number } }[];
    try {
      results = await this.db.batch([
        this.db.prepare(
          'INSERT INTO projects (id, subdomain, namespace, status, mode, storage_bucket, storage_prefix, created_at) '
          + 'SELECT ?, ?, ?, ?, ?, ?, ?, ? '
          + 'WHERE (SELECT COUNT(*) FROM members WHERE via = ? AND login = ? AND role = \'owner\') '
          + '< COALESCE((SELECT project_limit FROM users WHERE via = ? AND login = ?), ?)',
        ).bind(
          id, input.subdomain, input.namespace ?? input.subdomain, input.status ?? 'provisioning', input.mode ?? 'shared', storage.bucket, storage.prefix, createdAt,
          owner.via, owner.login, owner.via, owner.login, newcomer,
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
      return { ok: false, code: 'LIMIT_REACHED', message: `${owner.login} may own ${user ? user.projectLimit : newcomer} project(s)` };
    }
    return {
      ok: true,
      project: { id, subdomain: input.subdomain, namespace: input.namespace ?? input.subdomain, status: input.status ?? 'provisioning', mode: input.mode ?? 'shared', storage, createdAt, publicOrigin: null, icon: null, disabledDistributions: [], palettes: [], servedPalettes: [] },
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
      this.db.prepare('DELETE FROM members WHERE project_id = ?').bind(id),
      this.db.prepare('DELETE FROM project_secrets WHERE project_id = ?').bind(id),
      this.db.prepare('DELETE FROM project_resources WHERE project_id = ?').bind(id),
      this.db.prepare('DELETE FROM project_journal WHERE project_id = ?').bind(id),
      this.db.prepare('DELETE FROM projects WHERE id = ?').bind(id),
    ]);
    return changed(done[done.length - 1]) > 0;
  }

  async setPublicOrigin(id: string, origin: string | null): Promise<boolean> {
    const value = origin === null ? null : asPublicOrigin(origin);
    if (origin !== null && value === null) return false;
    return changed(await this.db.prepare('UPDATE projects SET public_origin = ? WHERE id = ?').bind(value, id).run()) > 0;
  }

  async setIcon(id: string, icon: string | null): Promise<boolean> {
    const value = icon === null ? null : asIconAddress(icon);
    if (icon !== null && value === null) return false;
    return changed(await this.db.prepare('UPDATE projects SET icon = ? WHERE id = ?').bind(value, id).run()) > 0;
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
    ).bind(via, login, limitOf(limit), this.now()).run();
    return (await this.user({ via, login }))!;
  }
}
