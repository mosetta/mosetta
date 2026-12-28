// The registry over SQL — Cloudflare D1 in production, anything with the same few calls elsewhere.
//
// The database is reached through `ISqlDatabase`: the slice of D1's API this adapter uses
// (`prepare().bind().first()/all()/run()`, `batch()` — a transaction). A D1 binding IS one; a
// node:sqlite database or a Postgres client becomes one through a thin wrapper.
import { PermissionCatalogue } from '@mosetta/content/access';
import type { IOperationDefinition } from '@mosetta/server-action/access';
import { asAllowedRedirectOrigins, asDisabledDistributions, asPublicOrigin, asRetiredPaletteVersions, limitOf, projectPrefix, subdomainIssue } from './model';
import type { IIdentity, IMember, IMembership, IPaletteRecord, IProjectRecord, IProjectRole, IRoleGrant, IUserRecord, IUserRef, TProjectStatus } from './model';
import type { ICreateProjectInput, IProjectRegistry, IRegistryClock, TCreateProjectResult, TEnsurePaletteResult } from './registry';
import type { IProjectRoleState, IRoleActor, TRoleChange } from './roleChanges';
import { ProjectRoleRegistry } from './roleRegistry';
import type { TRoleMutationResult } from './roleRegistry';
import { SqlProjectRoleStore, OWNED_PROJECT_COUNT } from './sqlRoles';
import type { IProjectScope, IScopeFields, TScopeDeleteResult, TScopeWriteResult } from './scopes';
import { SqlHelpers } from './sql/database';
import type { ISqlDatabase, ISqlStatement } from './sql/database';
import { PROJECT_COLUMNS, PROJECT_LOOKUPS, SqlRegistryMappers } from './sql/mappers';
import type { IProjectRow, IProjectSnapshotRow } from './sql/mappers';
import { SqlExternalTileHostsStore } from './externalTileHosts';
import { SqlProjectRuntimeContexts } from './runtimeContexts';
import { SqlProjectMcpOverridesStore } from './mcpOverrides';
import { SqlPaletteCapabilityStore } from './paletteCapabilities';
import { SqlPaletteExtensionStore } from './paletteExtensions';
import { SqlProjectDomainsStore } from './projectDomains';
import { SqlPaletteStore } from './sql/sqlPaletteStore';
import { SqlUserAndScopeStore } from './sql/sqlUserAndScopeStore';
import { ProjectLookupCoalescer } from './sql/projectLookupCoalescer';

export type { ISqlDatabase, ISqlStatement };

export class SqlRegistry implements IProjectRegistry {
  /** @internal Only these complete, read-only statements can share a primary host connection. */
  static readonly userStatement = SqlUserAndScopeStore.userStatement;

  static readonly lookupStatements = Object.freeze(Object.values(PROJECT_LOOKUPS));

  private readonly now: () => string;

  private readonly newId: () => string;

  private readonly paletteStore: SqlPaletteStore;

  private readonly userAndScopeStore: SqlUserAndScopeStore;

  private readonly coalescer: ProjectLookupCoalescer;

  readonly externalTileHosts: SqlExternalTileHostsStore;

  readonly paletteCapabilities: SqlPaletteCapabilityStore;

  readonly paletteExtensions: SqlPaletteExtensionStore;

  readonly runtimeContexts: SqlProjectRuntimeContexts;

  readonly mcpOverrides: SqlProjectMcpOverridesStore;

  readonly domains: SqlProjectDomainsStore;

  constructor(private readonly db: ISqlDatabase, { now = () => new Date().toISOString(), newId = () => crypto.randomUUID() }: IRegistryClock = {}) {
    this.now = now;
    this.newId = newId;
    this.coalescer = ProjectLookupCoalescer.forBinding(this.db);
    this.externalTileHosts = new SqlExternalTileHostsStore(this.db, this.now, this.newId);
    this.paletteCapabilities = new SqlPaletteCapabilityStore(this.db);
    this.paletteExtensions = new SqlPaletteExtensionStore(this.db, this.now);
    this.runtimeContexts = new SqlProjectRuntimeContexts(this.db);
    this.mcpOverrides = new SqlProjectMcpOverridesStore(this.db, this.now);
    this.domains = new SqlProjectDomainsStore(this.db, this.now, this.newId);
    this.paletteStore = new SqlPaletteStore({ db: this.db, now: this.now, newId: this.newId, byId: (id) => this.byId(id), byNamespace: (namespace) => this.byNamespace(namespace) });
    this.userAndScopeStore = new SqlUserAndScopeStore({ db: this.db, now: this.now, newId: this.newId, byId: (id) => this.byId(id), roleState: (projectId) => this.roleState(projectId) });
  }

  private async lookupProject(column: keyof typeof PROJECT_LOOKUPS, value: string): Promise<IProjectRecord | null> {
    const { results } = await this.db.prepare(PROJECT_LOOKUPS[column]).bind(value).all<IProjectSnapshotRow>();
    return SqlRegistryMappers.projectWithPalettes(results);
  }

  bySubdomain(subdomain: string): Promise<IProjectRecord | null> {
    return this.coalescer.run(`sub:${subdomain}`, () => this.lookupProject('subdomain', subdomain));
  }

  byCustomDomain(domain: string): Promise<IProjectRecord | null> {
    const key = domain.trim().toLowerCase();
    return this.coalescer.run(`dom:${key}`, async () => {
      const projectId = await this.domains.findVerifiedProjectId(domain);
      return projectId ? this.byId(projectId) : null;
    });
  }

  byId(id: string): Promise<IProjectRecord | null> {
    return this.coalescer.run(`id:${id}`, () => this.lookupProject('id', id));
  }

  byNamespace(namespace: string): Promise<IProjectRecord | null> {
    return this.lookupProject('namespace', namespace);
  }

  async create(input: ICreateProjectInput): Promise<TCreateProjectResult> {
    const issue = subdomainIssue(input.subdomain);
    if (issue) return { ok: false, code: 'INVALID_SUBDOMAIN', message: issue };
    const owner = input.owner.id;
    const id = this.newId();
    const storage = input.storage ?? { bucket: null, prefix: projectPrefix(id) };
    const createdAt = this.now();
    const newcomer = limitOf(input.newcomerLimit);
    let results: { meta: { changes?: number } }[];
    try {
      const retired = await this.db.prepare('SELECT 1 AS retired FROM project_retirements WHERE subdomain = ? LIMIT 1')
        .bind(input.subdomain).first<{ retired: number }>();
      if (retired) return { ok: false, code: 'SUBDOMAIN_TAKEN', message: `${input.subdomain} is retired and cannot be reused` };
      results = await this.db.batch([
        this.db.prepare(
          'INSERT INTO projects (id, subdomain, namespace, status, mode, storage_bucket, storage_prefix, created_at) '
          + 'SELECT ?, ?, ?, ?, ?, ?, ?, ? '
          + 'WHERE EXISTS (SELECT 1 FROM users WHERE id = ?) '
          + 'AND NOT EXISTS (SELECT 1 FROM project_retirements WHERE subdomain = ?) '
          + `AND ${OWNED_PROJECT_COUNT} `
          + '< COALESCE((SELECT project_limit FROM users WHERE id = ?), ?)',
        ).bind(
          id, input.subdomain, input.namespace ?? input.subdomain, input.status ?? 'provisioning', input.mode ?? 'shared',
          storage.bucket, storage.prefix, createdAt, owner, input.subdomain, owner, owner, newcomer,
        ),
        this.db.prepare('INSERT INTO project_runtime_contexts (project_id, policy) SELECT id, \'isolated\' FROM projects WHERE id = ?').bind(id),
        this.db.prepare('INSERT INTO project_scopes (project_id, id, title, title_key, description, revision, created_at) SELECT id, \'common\', \'Common\', \'common\', \'\', 1, created_at FROM projects WHERE id = ?')
          .bind(id),
        ...SqlProjectRoleStore.seed(this.db, id, owner, new PermissionCatalogue().initialRoles(id)),
      ]);
    } catch (error) {
      if (SqlHelpers.isUniqueViolation(error)) return { ok: false, code: 'SUBDOMAIN_TAKEN', message: `${input.subdomain} is taken` };
      throw error;
    }
    if (SqlHelpers.changed(results[0]) === 0) {
      const user = await this.user(input.owner);
      return { ok: false, code: 'LIMIT_REACHED', message: user ? `${user.login} may own ${user.projectLimit ?? newcomer} project(s)` : 'nobody the platform knows — sign in again' };
    }
    this.coalescer.clear();
    return {
      ok: true,
      project: {
        id, subdomain: input.subdomain, namespace: input.namespace ?? input.subdomain,
        status: input.status ?? 'provisioning', mode: input.mode ?? 'shared', storage, createdAt,
        publicOrigin: null, disabledDistributions: [], retiredPaletteVersions: [], allowedRedirectOrigins: [], palettes: [], servedPalettes: [],
      },
    };
  }

  private async updateProjectColumn(id: string, sql: string, value: string | null): Promise<boolean> {
    const changed = SqlHelpers.changed(await this.db.prepare(sql).bind(value, id).run()) > 0;
    if (changed) this.coalescer.clear();
    return changed;
  }

  setStatus(id: string, status: TProjectStatus): Promise<boolean> {
    return this.updateProjectColumn(id, 'UPDATE projects SET status = ? WHERE id = ?', status);
  }

  async remove(id: string): Promise<boolean> {
    const done = await this.db.batch([
      // Its own palettes go with it, detached from every site first.
      this.db.prepare('DELETE FROM palette_attachments WHERE project_id = ? OR brand IN (SELECT brand FROM tile_palettes WHERE project_id = ?)').bind(id, id),
      this.db.prepare('DELETE FROM project_external_tile_hosts WHERE project_id = ?').bind(id),
      this.db.prepare('DELETE FROM project_mcp_overrides WHERE project_id = ?').bind(id),
      this.db.prepare('DELETE FROM project_domains WHERE project_id = ?').bind(id),
      this.db.prepare('DELETE FROM tile_palettes WHERE project_id = ?').bind(id),
      this.db.prepare('DELETE FROM grants WHERE project_id = ?').bind(id),
      this.db.prepare('DELETE FROM project_roles WHERE project_id = ?').bind(id),
      this.db.prepare('DELETE FROM project_secrets WHERE project_id = ?').bind(id),
      this.db.prepare('DELETE FROM projects WHERE id = ?').bind(id),
    ]);
    const removed = SqlHelpers.changed(done[done.length - 1]) > 0;
    if (removed) this.coalescer.clear();
    return removed;
  }

  setPublicOrigin(id: string, origin: string | null): Promise<boolean> {
    const value = origin === null ? null : asPublicOrigin(origin);
    if (origin !== null && value === null) return Promise.resolve(false);
    return this.updateProjectColumn(id, 'UPDATE projects SET public_origin = ? WHERE id = ?', value);
  }

  setDisabledDistributions(id: string, namespaces: readonly string[]): Promise<boolean> {
    const value = asDisabledDistributions(namespaces);
    if (value === null) return Promise.resolve(false);
    return this.updateProjectColumn(id, 'UPDATE projects SET disabled_distributions = ? WHERE id = ?', value.length ? JSON.stringify(value) : null);
  }

  setRetiredPaletteVersions(id: string, versions: readonly string[]): Promise<boolean> {
    const value = asRetiredPaletteVersions(versions);
    if (value === null) return Promise.resolve(false);
    return this.updateProjectColumn(id, 'UPDATE projects SET retired_palette_versions = ? WHERE id = ?', value.length ? JSON.stringify(value) : null);
  }

  setAllowedRedirectOrigins(id: string, origins: readonly string[]): Promise<boolean> {
    const value = asAllowedRedirectOrigins(origins);
    if (value === null) return Promise.resolve(false);
    return this.updateProjectColumn(id, 'UPDATE projects SET allowed_redirect_origins = ? WHERE id = ?', value.length ? JSON.stringify(value) : null);
  }

  palette = (brand: string): Promise<IPaletteRecord | null> => this.paletteStore.palette(brand);

  paletteById = (id: string): Promise<IPaletteRecord | null> => this.paletteStore.paletteById(id);

  async ensurePalette(
    ...args: [projectId: string, brand: string, paletteId?: string, options?: { readonly allowPlatformReserved?: boolean }]
  ): Promise<TEnsurePaletteResult> {
    const res = await this.paletteStore.ensurePalette(...args);
    if (res.ok) this.coalescer.clear();
    return res;
  }

  async ensureOwnPalette(projectId: string): Promise<IPaletteRecord | null> {
    const res = await this.paletteStore.ensureOwnPalette(projectId);
    if (res) this.coalescer.clear();
    return res;
  }

  async attachPalette(projectId: string, brand: string, ownerSubdomain: string): Promise<boolean> {
    const res = await this.paletteStore.attachPalette(projectId, brand, ownerSubdomain);
    if (res) this.coalescer.clear();
    return res;
  }

  async attachServed(projectId: string, brand: string, servedBy: string): Promise<boolean> {
    const res = await this.paletteStore.attachServed(projectId, brand, servedBy);
    if (res) this.coalescer.clear();
    return res;
  }

  async detachServed(projectId: string, brand: string): Promise<void> {
    await this.paletteStore.detachServed(projectId, brand);
    this.coalescer.clear();
  }

  async listFor(user: IUserRef): Promise<IMembership[]> {
    const { results } = await this.db.prepare(
      `SELECT ${PROJECT_COLUMNS}, g.role_id FROM grants g JOIN projects p ON p.id = g.project_id `
      + 'WHERE g.user_id = ? AND p.status NOT IN (\'deleting\', \'deleted\') '
      + 'AND NOT EXISTS(SELECT 1 FROM project_retirements tombstone WHERE tombstone.project_id = p.id) '
      + 'ORDER BY p.created_at DESC, p.subdomain, g.role_id',
    ).bind(user.id).all<IProjectRow & { role_id: string }>();
    const byProject = new Map<string, { project: IProjectRecord; grants: IRoleGrant[] }>();
    for (const row of results) {
      const held = byProject.get(row.id) ?? { project: SqlRegistryMappers.projectOf(row), grants: [] };
      held.grants.push(SqlRegistryMappers.grantOf(row));
      byProject.set(row.id, held);
    }
    return [...byProject.values()];
  }

  async members(projectId: string): Promise<IMember[]> {
    const { results } = await this.db.prepare(
      'SELECT u.id, u.via, u.login, g.role_id FROM grants g JOIN users u ON u.id = g.user_id WHERE g.project_id = ? ORDER BY u.via, u.login, u.id, g.role_id',
    ).bind(projectId).all<{ id: string; via: string; login: string; role_id: string }>();
    return results.map((row) => ({ user: { id: row.id, via: row.via, login: row.login }, ...SqlRegistryMappers.grantOf(row) }));
  }

  scopes = (projectId: string): Promise<IProjectScope[]> => this.userAndScopeStore.scopes(projectId);

  scope = (projectId: string, scopeId: string): Promise<IProjectScope | null> => this.userAndScopeStore.scope(projectId, scopeId);

  createScope = (projectId: string, fields: IScopeFields, accessRevision?: number): Promise<TScopeWriteResult> => this.userAndScopeStore.createScope(projectId, fields, accessRevision);

  updateScope(
    ...args: [projectId: string, scopeId: string, revision: number, fields: IScopeFields, accessRevision?: number]
  ): Promise<TScopeWriteResult> {
    const [projectId, scopeId, revision, fields, accessRevision] = args;
    return this.userAndScopeStore.updateScope({ projectId, scopeId, revision, fields, accessRevision });
  }

  deleteScope(
    ...args: [projectId: string, scopeId: string, revision: number, accessRevision?: number]
  ): Promise<TScopeDeleteResult> {
    const [projectId, scopeId, revision, accessRevision] = args;
    return this.userAndScopeStore.deleteScope({ projectId, scopeId, revision, accessRevision });
  }

  async roles(projectId: string): Promise<IProjectRole[]> {
    return (await this.roleState(projectId))?.roles.map((role) => ({ ...role })) ?? [];
  }

  roleState(projectId: string, candidates: readonly string[] = []): Promise<IProjectRoleState | null> {
    return new SqlProjectRoleStore(this.db).read(projectId, candidates);
  }

  changeRoles(
    ...args: [projectId: string, revision: number, actor: IRoleActor, change: TRoleChange, operations: readonly IOperationDefinition[]]
  ): Promise<TRoleMutationResult> {
    const [projectId, revision, actor, change, operations] = args;
    return new ProjectRoleRegistry(new SqlProjectRoleStore(this.db), operations).change(projectId, revision, actor, change);
  }

  signIn = (identity: IIdentity): Promise<IUserRecord> => this.userAndScopeStore.signIn(identity);

  personAt = (issuer: string, login: string): Promise<IUserRecord> => this.userAndScopeStore.personAt(issuer, login);

  user = (user: IUserRef): Promise<IUserRecord | null> => this.userAndScopeStore.user(user);

  setProjectLimit = (user: IUserRef, limit: number): Promise<IUserRecord | null> => this.userAndScopeStore.setProjectLimit(user, limit);
}
