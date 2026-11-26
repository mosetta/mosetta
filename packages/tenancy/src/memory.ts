// The registry in memory — for unit tests and anything that needs a registry without a database.
// Single-threaded JS makes every operation atomic by construction.
import { asDisabledDistributions, asPublicOrigin, folded, limitOf, OWNER, PALETTE_ID_RE, paletteBrandIssue, paletteIdOf, projectPrefix, subdomainIssue, userIdOf } from './model';
import type { IIdentity, IMembership, IMember, IPaletteRecord, IPerson, IProjectRecord, IProjectRole, IRoleGrant, IUserRecord, IUserRef, TProjectStatus } from './model';
import type { ICreateProjectInput, IProjectRegistry, TCreateProjectResult, TEnsurePaletteResult } from './registry';
import { ScopeFields } from './scopes';
import { PermissionCatalogue } from '@mosetta/content/access';
import type { IOperationDefinition } from '@mosetta/server-action/access';
import { ProjectRoleChanges } from './roleChanges';
import type { IProjectRoleState, IRoleActor, TRoleChange } from './roleChanges';
import { ProjectRoleRegistry } from './roleRegistry';
import type { TRoleMutationResult } from './roleRegistry';
import type { IProjectScope, IScopeFields, TScopeWriteResult } from './scopes';

export interface IRegistryClock {
  /** ISO time of a record's creation */
  readonly now?: () => string;
  /** a new opaque identity for a record */
  readonly newId?: () => string;
}

const sorted = (grants: readonly IRoleGrant[]): IRoleGrant[] => grants.map((grant) => ({ ...grant })).sort((a, b) => a.roleId.localeCompare(b.roleId));

export interface IMemoryRegistryOptions extends IRegistryClock {
  /** People with no external identity yet; sign-in never claims them by a matching login. */
  readonly people?: readonly IPerson[];
}

export class MemoryRegistry implements IProjectRegistry {
  /** by id */
  private readonly users = new Map<string, IUserRecord>();

  /** Exact external identities; null subjects are unbound legacy records and never claimable by name. */
  private readonly identities: { user: string; issuer: string; subject: string | null; login: string; seenAt: string | null }[] = [];

  private readonly projects = new Map<string, IProjectRecord>();

  /** projectId → the person's id → the roles they hold there */
  private readonly memberships = new Map<string, Map<string, IRoleGrant[]>>();

  /** Every role definition, by its stable ID. */
  private readonly ownRoles = new Map<string, Map<string, IProjectRole>>();

  private readonly roleRevisions = new Map<string, number>();

  private readonly scopeLists = new Map<string, Map<string, IProjectScope>>();

  private readonly palettes = new Map<string, IPaletteRecord>();

  /** project → the palettes it takes as services, by brand → their publisher */
  private readonly served = new Map<string, Map<string, string>>();

  /** projectId → the brands attached, in order */
  private readonly attachments = new Map<string, string[]>();

  private readonly now: () => string;

  private readonly newId: () => string;

  constructor({ now = () => new Date().toISOString(), newId = () => crypto.randomUUID(), people = [] }: IMemoryRegistryOptions = {}) {
    this.now = now;
    this.newId = newId;
    for (const person of people) {
      const known: IPerson = { id: person.id, via: folded(person.via), login: folded(person.login) };
      this.users.set(known.id, { ...known, projectLimit: null, createdAt: this.now() });
      this.identities.push({ user: known.id, issuer: known.via, subject: null, login: known.login, seenAt: null });
    }
  }

  bySubdomain(subdomain: string): Promise<IProjectRecord | null> {
    const project = [...this.projects.values()].find((p) => p.subdomain === subdomain);
    return Promise.resolve(project ? this.withPalettes(project) : null);
  }

  byId(id: string): Promise<IProjectRecord | null> {
    const project = this.projects.get(id);
    return Promise.resolve(project ? this.withPalettes(project) : null);
  }

  byNamespace(namespace: string): Promise<IProjectRecord | null> {
    const project = [...this.projects.values()].find((p) => p.namespace === namespace);
    return Promise.resolve(project ? this.withPalettes(project) : null);
  }

  private withPalettes(project: IProjectRecord): IProjectRecord {
    const palettes = [...(this.attachments.get(project.id) ?? [])];
    const served = this.served.get(project.id) ?? new Map<string, string>();
    return { ...project, palettes, servedPalettes: palettes.filter((brand) => served.has(brand)) };
  }

  /** Count universal ownership through includes too; invalid definitions never reduce a quota. */
  private ownsProject(projectId: string, userId: string): boolean {
    const roles = this.ownRoles.get(projectId);
    const visited = new Set<string>();
    const universal = (roleId: string): boolean => {
      if (visited.has(roleId)) return false;
      visited.add(roleId);
      const role = roles?.get(roleId);
      return !!role && (role.allowances.some((one) => one.permission === '*' && one.scopeId === '*') || role.includes.some(universal));
    };
    return (this.memberships.get(projectId)?.get(userId) ?? []).some(({ roleId }) => universal(roleId));
  }

  create(input: ICreateProjectInput): Promise<TCreateProjectResult> {
    const issue = subdomainIssue(input.subdomain);
    if (issue) return Promise.resolve({ ok: false, code: 'INVALID_SUBDOMAIN', message: issue });
    const user = this.users.get(input.owner.id);
    if (!user) return Promise.resolve({ ok: false, code: 'LIMIT_REACHED', message: 'nobody the platform knows — sign in again' });
    const owned = [...this.projects.keys()].filter((projectId) => this.ownsProject(projectId, user.id)).length;
    const limit = user.projectLimit ?? limitOf(input.newcomerLimit);
    if (owned >= limit) {
      return Promise.resolve({ ok: false, code: 'LIMIT_REACHED', message: `${user.login} may own ${limit} project(s)` });
    }
    const namespace = input.namespace ?? input.subdomain;
    if ([...this.projects.values()].some((p) => p.subdomain === input.subdomain || p.namespace === namespace)) {
      return Promise.resolve({ ok: false, code: 'SUBDOMAIN_TAKEN', message: `${input.subdomain} is taken` });
    }
    const id = this.newId();
    const project: IProjectRecord = {
      id,
      subdomain: input.subdomain,
      namespace,
      status: input.status ?? 'provisioning',
      ready: true,
      mode: input.mode ?? 'shared',
      storage: input.storage ?? { bucket: null, prefix: projectPrefix(id) },
      createdAt: this.now(),
      publicOrigin: null,
      disabledDistributions: [],
      palettes: [],
      servedPalettes: [],
    };
    this.projects.set(id, project);
    this.memberships.set(id, new Map<string, IRoleGrant[]>([[user.id, [{ roleId: OWNER }]]]));
    this.ownRoles.set(id, new Map(new PermissionCatalogue().initialRoles(id).map((role) => [role.id, role])));
    this.roleRevisions.set(id, 1);
    const common = ScopeFields.common(id, project.createdAt);
    this.scopeLists.set(id, new Map([[common.id, common]]));
    return Promise.resolve({ ok: true, project });
  }

  setStatus(id: string, status: TProjectStatus): Promise<boolean> {
    const project = this.projects.get(id);
    if (!project) return Promise.resolve(false);
    this.projects.set(id, { ...project, status });
    return Promise.resolve(true);
  }

  remove(id: string): Promise<boolean> {
    if (!this.projects.delete(id)) return Promise.resolve(false);
    this.memberships.delete(id);
    this.ownRoles.delete(id);
    this.roleRevisions.delete(id);
    this.scopeLists.delete(id);
    this.attachments.delete(id);
    for (const palette of [...this.palettes.values()].filter((p) => p.projectId === id)) {
      this.palettes.delete(palette.brand);
      for (const [project, brands] of this.attachments) this.attachments.set(project, brands.filter((b) => b !== palette.brand));
    }
    return Promise.resolve(true);
  }

  palette(brand: string): Promise<IPaletteRecord | null> {
    return Promise.resolve(this.palettes.get(brand) ?? null);
  }

  paletteById(id: string): Promise<IPaletteRecord | null> {
    return Promise.resolve([...this.palettes.values()].find((p) => p.id === id) ?? null);
  }

  scopes(projectId: string): Promise<IProjectScope[]> {
    return Promise.resolve(ScopeFields.sorted([...(this.scopeLists.get(projectId)?.values() ?? [])]));
  }

  scope(projectId: string, scopeId: string): Promise<IProjectScope | null> {
    const found = this.scopeLists.get(projectId)?.get(scopeId);
    return Promise.resolve(found ? { ...found } : null);
  }

  createScope(projectId: string, fields: IScopeFields, accessRevision?: number): Promise<TScopeWriteResult> {
    const normalized = ScopeFields.of(fields);
    if (!normalized) return Promise.resolve({ ok: false, code: 'INVALID_SCOPE' });
    const scopes = this.scopeLists.get(projectId);
    if (!scopes) return Promise.resolve({ ok: false, code: 'NO_PROJECT' });
    if (accessRevision !== undefined && this.roleRevisions.get(projectId) !== accessRevision) return Promise.resolve({ ok: false, code: 'CONFLICT' });
    if ([...scopes.values()].some((scope) => scope.title.toLowerCase() === normalized.key)) {
      return Promise.resolve({ ok: false, code: 'TITLE_TAKEN' });
    }
    const id = ScopeFields.idOf(this.newId());
    if (scopes.has(id)) return Promise.resolve({ ok: false, code: 'CONFLICT' });
    const scope: IProjectScope = { projectId, id, title: normalized.title, description: normalized.description, revision: 1, createdAt: this.now() };
    scopes.set(id, scope);
    this.roleRevisions.set(projectId, this.roleRevisions.get(projectId)! + 1);
    return Promise.resolve({ ok: true, scope: { ...scope } });
  }

  updateScope(projectId: string, scopeId: string, revision: number, fields: IScopeFields, accessRevision?: number): Promise<TScopeWriteResult> {
    const normalized = ScopeFields.of(fields);
    if (!normalized) return Promise.resolve({ ok: false, code: 'INVALID_SCOPE' });
    if (!Number.isSafeInteger(revision) || revision < 1) return Promise.resolve({ ok: false, code: 'CONFLICT' });
    const scopes = this.scopeLists.get(projectId);
    const previous = scopes?.get(scopeId);
    if (!previous) return Promise.resolve({ ok: false, code: 'NOT_FOUND' });
    if (accessRevision !== undefined && this.roleRevisions.get(projectId) !== accessRevision) return Promise.resolve({ ok: false, code: 'CONFLICT' });
    if (revision !== previous.revision) return Promise.resolve({ ok: false, code: 'CONFLICT' });
    if ([...scopes!.values()].some((scope) => scope.id !== scopeId && scope.title.toLowerCase() === normalized.key)) {
      return Promise.resolve({ ok: false, code: 'TITLE_TAKEN' });
    }
    const scope: IProjectScope = { ...previous, title: normalized.title, description: normalized.description, revision: previous.revision + 1 };
    scopes!.set(scopeId, scope);
    this.roleRevisions.set(projectId, this.roleRevisions.get(projectId)! + 1);
    return Promise.resolve({ ok: true, scope: { ...scope } });
  }

  ensurePalette(projectId: string, brand: string, paletteId?: string): Promise<TEnsurePaletteResult> {
    if (paletteId !== undefined && !PALETTE_ID_RE.test(paletteId)) {
      return Promise.resolve({ ok: false, code: 'INVALID_PALETTE_ID', message: `invalid palette id "${paletteId}"` });
    }
    const project = this.projects.get(projectId);
    if (!project) return Promise.resolve({ ok: false, code: 'PROJECT_NOT_FOUND', message: `project "${projectId}" not found` });
    const known = this.palettes.get(brand);
    if (known) {
      if (known.projectId !== projectId) {
        return Promise.resolve({ ok: false, code: 'BRAND_TAKEN', message: `brand "${brand}" already belongs to another project` });
      }
      const attached = this.attachments.get(projectId) ?? [];
      if (!attached.includes(known.brand)) this.attachments.set(projectId, [...attached, known.brand]);
      return Promise.resolve({ ok: true, palette: known, synced: Boolean(paletteId && known.id !== paletteId) });
    }
    if (brand !== project.namespace) {
      const issue = paletteBrandIssue(brand);
      if (issue) return Promise.resolve({ ok: false, code: 'INVALID_BRAND', message: `brand "${brand}": ${issue}` });
      const ownerOfNs = [...this.projects.values()].find((p) => p.namespace === brand && p.id !== projectId);
      if (ownerOfNs) {
        return Promise.resolve({ ok: false, code: 'BRAND_TAKEN', message: `brand "${brand}" is already reserved by another project` });
      }
    }
    if (paletteId) {
      const byId = [...this.palettes.values()].find((p) => p.id === paletteId);
      if (byId && byId.brand !== brand) {
        return Promise.resolve({ ok: false, code: 'PALETTE_ID_CONFLICT', message: `palette id "${paletteId}" already belongs to palette "${byId.brand}" — generate a new id in mosetta.json` });
      }
    }
    const palette: IPaletteRecord = { id: paletteId ?? paletteIdOf(this.newId()), brand, projectId, createdAt: this.now() };
    this.palettes.set(palette.brand, palette);
    const attached = this.attachments.get(projectId) ?? [];
    if (!attached.includes(palette.brand)) this.attachments.set(projectId, [...attached, palette.brand]);
    return Promise.resolve({ ok: true, palette, synced: false });
  }

  async ensureOwnPalette(projectId: string): Promise<IPaletteRecord | null> {
    const project = this.projects.get(projectId);
    if (!project) return null;
    const ensured = await this.ensurePalette(projectId, project.namespace);
    return ensured.ok ? ensured.palette : null;
  }

  attachServed(projectId: string, brand: string, servedBy: string): Promise<boolean> {
    const palette = this.palettes.get(brand);
    if (!this.projects.has(projectId) || !palette || palette.projectId === projectId) return Promise.resolve(false);
    const attached = this.attachments.get(projectId) ?? [];
    if (!attached.includes(brand)) this.attachments.set(projectId, [...attached, brand]);
    const served = this.served.get(projectId) ?? new Map<string, string>();
    served.set(brand, servedBy);
    this.served.set(projectId, served);
    return Promise.resolve(true);
  }

  detachServed(projectId: string, brand: string): Promise<void> {
    if (this.served.get(projectId)?.delete(brand)) {
      this.attachments.set(projectId, (this.attachments.get(projectId) ?? []).filter((b) => b !== brand));
    }
    return Promise.resolve();
  }

  setPublicOrigin(id: string, origin: string | null): Promise<boolean> {
    const project = this.projects.get(id);
    const value = origin === null ? null : asPublicOrigin(origin);
    if (!project || (origin !== null && value === null)) return Promise.resolve(false);
    this.projects.set(id, { ...project, publicOrigin: value });
    return Promise.resolve(true);
  }

  setDisabledDistributions(id: string, namespaces: readonly string[]): Promise<boolean> {
    const project = this.projects.get(id);
    const value = asDisabledDistributions(namespaces);
    if (!project || value === null) return Promise.resolve(false);
    this.projects.set(id, { ...project, disabledDistributions: value });
    return Promise.resolve(true);
  }

  listFor(user: IUserRef): Promise<IMembership[]> {
    const out: IMembership[] = [];
    for (const [id, members] of this.memberships) {
      const grants = members.get(user.id);
      const project = this.projects.get(id);
      if (grants?.length && project) out.push({ project, grants: sorted(grants) });
    }
    return Promise.resolve(out.sort((a, b) => b.project.createdAt.localeCompare(a.project.createdAt) || a.project.subdomain.localeCompare(b.project.subdomain)));
  }

  members(projectId: string): Promise<IMember[]> {
    const members: IMember[] = [...(this.memberships.get(projectId) ?? [])].flatMap(([id, grants]) => {
      const user = this.users.get(id);
      return user ? sorted(grants).map((grant) => ({ user: { id, via: user.via, login: user.login }, ...grant })) : [];
    });
    const key = (m: IMember): string => `${m.user.via}:${m.user.login}:${m.user.id}`;
    // a stable sort: a person's roles stay in their order
    return Promise.resolve(members.sort((a, b) => key(a).localeCompare(key(b))));
  }

  roles(projectId: string): Promise<IProjectRole[]> {
    const roles = [...(this.ownRoles.get(projectId)?.values() ?? [])].sort((a, b) => a.id.localeCompare(b.id));
    return Promise.resolve(roles.map((role) => ({ ...role, allowances: role.allowances.map((one) => ({ ...one })), includes: [...role.includes] })));
  }

  async roleState(projectId: string, candidates: readonly string[] = []): Promise<IProjectRoleState | null> {
    if (!this.projects.has(projectId)) return null;
    const members = [...(this.memberships.get(projectId) ?? [])].flatMap(([userId, held]) => held.map(({ roleId }) => ({ userId, roleId })));
    const relevant = new Set([...candidates, ...members.map(({ userId }) => userId)]);
    const humanIds = [...new Set(this.identities.filter((identity) => identity.subject !== null && relevant.has(identity.user)).map((identity) => identity.user))];
    return {
      projectId, revision: this.roleRevisions.get(projectId)!, scopeIds: [...this.scopeLists.get(projectId)!.keys()],
      roles: await this.roles(projectId), members, humanIds, invitations: [],
    };
  }

  private commitRoles(projectId: string, revision: number, next: IProjectRoleState): Promise<boolean> {
    if (this.roleRevisions.get(projectId) !== revision || next.projectId !== projectId || next.revision !== revision + 1) return Promise.resolve(false);
    const state = ProjectRoleChanges.copy(next);
    const members = new Map<string, IRoleGrant[]>();
    for (const { userId, roleId } of state.members) members.set(userId, [...(members.get(userId) ?? []), { roleId }]);
    this.ownRoles.set(projectId, new Map(state.roles.map((role) => [role.id, role])));
    this.memberships.set(projectId, members);
    this.roleRevisions.set(projectId, state.revision);
    return Promise.resolve(true);
  }

  changeRoles(projectId: string, revision: number, actor: IRoleActor, change: TRoleChange, operations: readonly IOperationDefinition[]): Promise<TRoleMutationResult> {
    const store = { read: (id: string, candidates?: readonly string[]) => this.roleState(id, candidates), commit: (id: string, at: number, next: IProjectRoleState) => this.commitRoles(id, at, next) };
    return new ProjectRoleRegistry(store, operations).change(projectId, revision, actor, change);
  }

  signIn(identity: IIdentity): Promise<IUserRecord> {
    const issuer = identity.issuer;
    const login = folded(identity.login);
    const at = this.now();
    const held = this.identities.find((i) => i.issuer === issuer && i.subject === identity.subject)
      ?? this.newPerson(issuer, login, at);
    held.subject = identity.subject;
    held.login = login;
    held.seenAt = at;
    const user: IUserRecord = { ...this.users.get(held.user)!, via: issuer, login };
    this.users.set(user.id, user);
    return Promise.resolve(user);
  }

  personAt(issuer: string, login: string): Promise<IUserRecord> {
    const at = folded(issuer);
    const name = folded(login);
    const held = this.identities.filter((i) => i.issuer === at && i.login === name)
      .sort((a, b) => (b.seenAt ?? '').localeCompare(a.seenAt ?? '') || a.user.localeCompare(b.user))[0]
      ?? this.newPerson(at, name, this.now());
    return Promise.resolve(this.users.get(held.user)!);
  }

  /** A new person and an unbound identity; only an explicit subject may later identify them. */
  private newPerson(issuer: string, login: string, at: string) {
    const id = userIdOf(this.newId());
    this.users.set(id, { id, via: issuer, login, projectLimit: null, createdAt: at });
    const identity = { user: id, issuer, subject: null as string | null, login, seenAt: null as string | null };
    this.identities.push(identity);
    return identity;
  }

  user(user: IUserRef): Promise<IUserRecord | null> {
    return Promise.resolve(this.users.get(user.id) ?? null);
  }

  setProjectLimit(user: IUserRef, limit: number): Promise<IUserRecord | null> {
    const known = this.users.get(user.id);
    if (!known) return Promise.resolve(null);
    const updated: IUserRecord = { ...known, projectLimit: limitOf(limit) };
    this.users.set(known.id, updated);
    return Promise.resolve(updated);
  }
}
