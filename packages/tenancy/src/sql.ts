// The registry over SQL — Cloudflare D1 in production, anything with the same few calls elsewhere.
//
// The database is reached through `ISqlDatabase`: the slice of D1's API this adapter uses
// (`prepare().bind().first()/all()/run()`, `batch()` — a transaction). A D1 binding IS one; a
// node:sqlite database or a Postgres client becomes one through a thin wrapper.
//
// The SQL is the subset SQLite and Postgres share: `?` placeholders (a Postgres wrapper numbers
// them), `INSERT … SELECT … WHERE`, `ON CONFLICT … DO UPDATE/NOTHING`, text timestamps, ids made
// by the application. Nothing D1-specific. The schema is in ../migrations (plain SQL files).
import { asDisabledDistributions, asPublicOrigin, folded, limitOf, PALETTE_ID_RE, paletteBrandIssue, paletteIdOf, projectPrefix, subdomainIssue, userIdOf } from './model';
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
import type { ICreateProjectInput, IProjectRegistry, TCreateProjectResult, TEnsurePaletteResult } from './registry';
import type { IRegistryClock } from './memory';
import { ScopeFields } from './scopes';
import { PermissionCatalogue } from '@mosetta/content/access';
import type { IOperationDefinition } from '@mosetta/server-action/access';
import type { IProjectRoleState, IRoleActor, TRoleChange } from './roleChanges';
import { ProjectRoleRegistry } from './roleRegistry';
import type { TRoleMutationResult } from './roleRegistry';
import { SqlProjectRoleStore, OWNED_PROJECT_COUNT } from './sqlRoles';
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
  ready: number; retired: number;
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

const PROJECT_COLUMNS = 'p.id, p.subdomain, p.status, p.ready, EXISTS(SELECT 1 FROM project_retirements tombstone WHERE tombstone.project_id=p.id) AS retired, p.mode, p.storage_bucket, p.storage_prefix, p.created_at, p.public_origin, p.namespace, p.disabled_distributions';

/** a project with the palettes attached to it: a row per palette (one with none when there is none) */
const PROJECT_WITH_PALETTES = `SELECT ${PROJECT_COLUMNS}, a.brand AS palette, a.served_by AS served_by FROM projects p LEFT JOIN palette_attachments a ON a.project_id = p.id`;
const PALETTE_ORDER = 'ORDER BY a.attached_at, a.brand';

interface IPaletteRow {
  id: string;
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
  ready: row.ready === 1, retired: row.retired === 1,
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

/** A whole-role assignment as its row keeps it. */
const grantOf = (row: { role_id: string }): IRoleGrant => ({ roleId: row.role_id });


const paletteOf = (row: IPaletteRow): IPaletteRecord => ({ id: row.id, brand: row.brand, projectId: row.project_id, createdAt: row.created_at });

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
          + `AND ${OWNED_PROJECT_COUNT} `
          + '< COALESCE((SELECT project_limit FROM users WHERE id = ?), ?)',
        ).bind(
          id, input.subdomain, input.namespace ?? input.subdomain, input.status ?? 'provisioning', input.mode ?? 'shared', storage.bucket, storage.prefix, createdAt,
          owner, owner, owner, newcomer,
        ),
        this.db.prepare('INSERT INTO project_scopes (project_id, id, title, title_key, description, revision, created_at) SELECT id, \'common\', \'Common\', \'common\', \'\', 1, created_at FROM projects WHERE id = ?')
          .bind(id),
        ...SqlProjectRoleStore.seed(this.db, id, owner, new PermissionCatalogue().initialRoles(id)),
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
    const row = await this.db.prepare('SELECT id, brand, project_id, created_at FROM tile_palettes WHERE brand = ?').bind(brand).first<IPaletteRow>();
    return row ? paletteOf(row) : null;
  }

  async paletteById(id: string): Promise<IPaletteRecord | null> {
    const row = await this.db.prepare('SELECT id, brand, project_id, created_at FROM tile_palettes WHERE id = ?').bind(id).first<IPaletteRow>();
    return row ? paletteOf(row) : null;
  }

  async ensurePalette(projectId: string, brand: string, paletteId?: string): Promise<TEnsurePaletteResult> {
    if (paletteId !== undefined && !PALETTE_ID_RE.test(paletteId)) {
      return { ok: false, code: 'INVALID_PALETTE_ID', message: `invalid palette id "${paletteId}"` };
    }
    const project = await this.byId(projectId);
    if (!project) return { ok: false, code: 'PROJECT_NOT_FOUND', message: `project "${projectId}" not found` };
    const existing = await this.palette(brand);
    if (existing) {
      if (existing.projectId !== projectId) {
        return { ok: false, code: 'BRAND_TAKEN', message: `brand "${brand}" already belongs to another project` };
      }
      await this.db.prepare('INSERT INTO palette_attachments (project_id, brand, attached_at) VALUES (?, ?, ?) ON CONFLICT (project_id, brand) DO NOTHING')
        .bind(projectId, brand, this.now()).run();
      return { ok: true, palette: existing, synced: Boolean(paletteId && existing.id !== paletteId) };
    }
    if (brand !== project.namespace) {
      const issue = paletteBrandIssue(brand);
      if (issue) return { ok: false, code: 'INVALID_BRAND', message: `brand "${brand}": ${issue}` };
      const ownerOfNs = await this.byNamespace(brand);
      if (ownerOfNs && ownerOfNs.id !== projectId) {
        return { ok: false, code: 'BRAND_TAKEN', message: `brand "${brand}" is already reserved by another project` };
      }
    }
    if (paletteId) {
      const byId = await this.paletteById(paletteId);
      if (byId && byId.brand !== brand) {
        return { ok: false, code: 'PALETTE_ID_CONFLICT', message: `palette id "${paletteId}" already belongs to palette "${byId.brand}" — generate a new id in mosetta.json` };
      }
    }
    const at = this.now();
    const id = paletteId ?? paletteIdOf(this.newId());
    try {
      await this.db.batch([
        this.db.prepare(
          'INSERT INTO tile_palettes (id, brand, project_id, created_at) SELECT ?, ?, id, ? FROM projects WHERE id = ? '
          + 'ON CONFLICT (brand) DO NOTHING',
        ).bind(id, brand, at, projectId),
        this.db.prepare(
          'INSERT INTO palette_attachments (project_id, brand, attached_at) SELECT p.id, t.brand, ? FROM projects p '
          + 'JOIN tile_palettes t ON t.project_id = p.id AND t.brand = ? WHERE p.id = ? '
          + 'ON CONFLICT (project_id, brand) DO NOTHING',
        ).bind(at, brand, projectId),
      ]);
    } catch {
      const byId = paletteId ? await this.paletteById(paletteId) : null;
      if (byId && byId.brand !== brand) {
        return { ok: false, code: 'PALETTE_ID_CONFLICT', message: `palette id "${paletteId}" already belongs to palette "${byId.brand}" — generate a new id in mosetta.json` };
      }
      throw new Error(`ensuring palette "${brand}" failed`);
    }
    const row = await this.palette(brand);
    if (!row) return { ok: false, code: 'PROJECT_NOT_FOUND', message: `project "${projectId}" not found` };
    if (row.projectId !== projectId) {
      return { ok: false, code: 'BRAND_TAKEN', message: `brand "${brand}" already belongs to another project` };
    }
    return { ok: true, palette: row, synced: Boolean(paletteId && row.id !== paletteId) };
  }

  async ensureOwnPalette(projectId: string): Promise<IPaletteRecord | null> {
    const project = await this.byId(projectId);
    if (!project) return null;
    const ensured = await this.ensurePalette(projectId, project.namespace);
    return ensured.ok ? ensured.palette : null;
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
      `SELECT ${PROJECT_COLUMNS}, g.role_id FROM grants g JOIN projects p ON p.id = g.project_id `
      + 'WHERE g.user_id = ? ORDER BY p.created_at DESC, p.subdomain, g.role_id',
    ).bind(user.id).all<IProjectRow & { role_id: string }>();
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
      'SELECT u.id, u.via, u.login, g.role_id FROM grants g JOIN users u ON u.id = g.user_id WHERE g.project_id = ? ORDER BY u.via, u.login, u.id, g.role_id',
    ).bind(projectId).all<{ id: string; via: string; login: string; role_id: string }>();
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

  async createScope(projectId: string, fields: IScopeFields, accessRevision?: number): Promise<TScopeWriteResult> {
    const normalized = ScopeFields.of(fields);
    if (!normalized) return { ok: false, code: 'INVALID_SCOPE' };
    const id = ScopeFields.idOf(this.newId());
    const row = await this.db.prepare(
      'INSERT INTO project_scopes (project_id, id, title, title_key, description, revision, created_at) '
      + 'SELECT ?, ?, ?, ?, ?, 1, ? WHERE EXISTS (SELECT 1 FROM projects WHERE id = ?) '
      + 'AND (? IS NULL OR EXISTS (SELECT 1 FROM project_access_versions WHERE project_id = ? AND revision = ?)) '
      + 'ON CONFLICT DO NOTHING RETURNING project_id, id, title, description, revision, created_at',
    ).bind(projectId, id, normalized.title, normalized.key, normalized.description, this.now(), projectId, accessRevision ?? null, projectId, accessRevision ?? null).first<IScopeRow>();
    if (row) return { ok: true, scope: scopeOf(row) };
    if (!await this.byId(projectId)) return { ok: false, code: 'NO_PROJECT' };
    if (accessRevision !== undefined && (await this.roleState(projectId))?.revision !== accessRevision) return { ok: false, code: 'CONFLICT' };
    return { ok: false, code: await this.scope(projectId, id) ? 'CONFLICT' : 'TITLE_TAKEN' };
  }

  async updateScope(projectId: string, scopeId: string, revision: number, fields: IScopeFields, accessRevision?: number): Promise<TScopeWriteResult> {
    const normalized = ScopeFields.of(fields);
    if (!normalized) return { ok: false, code: 'INVALID_SCOPE' };
    if (!Number.isSafeInteger(revision) || revision < 1) return { ok: false, code: 'CONFLICT' };
    try {
      const row = await this.db.prepare(
        'UPDATE project_scopes SET title = ?, title_key = ?, description = ?, revision = revision + 1 '
        + 'WHERE project_id = ? AND id = ? AND revision = ? '
        + 'AND (? IS NULL OR EXISTS (SELECT 1 FROM project_access_versions WHERE project_id = ? AND revision = ?)) '
        + 'RETURNING project_id, id, title, description, revision, created_at',
      ).bind(normalized.title, normalized.key, normalized.description, projectId, scopeId, revision, accessRevision ?? null, projectId, accessRevision ?? null).first<IScopeRow>();
      if (row) return { ok: true, scope: scopeOf(row) };
    } catch (error) {
      if (isUniqueViolation(error)) return { ok: false, code: 'TITLE_TAKEN' };
      throw error;
    }
    return { ok: false, code: await this.scope(projectId, scopeId) ? 'CONFLICT' : 'NOT_FOUND' };
  }

  async roles(projectId: string): Promise<IProjectRole[]> {
    return (await this.roleState(projectId))?.roles.map((role) => ({ ...role })) ?? [];
  }

  roleState(projectId: string, candidates: readonly string[] = []): Promise<IProjectRoleState | null> {
    return new SqlProjectRoleStore(this.db).read(projectId, candidates);
  }

  changeRoles(projectId: string, revision: number, actor: IRoleActor, change: TRoleChange, operations: readonly IOperationDefinition[]): Promise<TRoleMutationResult> {
    return new ProjectRoleRegistry(new SqlProjectRoleStore(this.db), operations).change(projectId, revision, actor, change);
  }

  async signIn(identity: IIdentity): Promise<IUserRecord> {
    const issuer = identity.issuer;
    const login = folded(identity.login);
    const { subject } = identity;
    const at = this.now();
    const known = () => this.db.prepare('SELECT user_id, login FROM identities WHERE issuer = ? AND subject = ?')
      .bind(issuer, subject).first<{ user_id: string; login: string }>();
    let held = await known();
    if (!held) {
      try {
        // Only the exact verified issuer/subject pair identifies a person. Display names never do.
        const id = userIdOf(this.newId());
        await this.db.batch([
          this.db.prepare('INSERT INTO users (id, via, login, project_limit, created_at) VALUES (?, ?, ?, NULL, ?)').bind(id, issuer, login, at),
          this.db.prepare('INSERT INTO identities (user_id, issuer, subject, login, created_at) VALUES (?, ?, ?, ?, ?)').bind(id, issuer, subject, login, at),
        ]);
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
