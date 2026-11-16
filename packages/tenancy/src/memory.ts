// The registry in memory — for unit tests and anything that needs a registry without a database.
// Single-threaded JS makes every operation atomic by construction.
import { asDisabledDistributions, asPublicOrigin, folded, limitOf, OWNER, projectPrefix, subdomainIssue, userIdOf } from './model';
import type { IIdentity, IMembership, IMember, IPaletteRecord, IPerson, IProjectRecord, IProjectRole, IRoleGrant, IUserRecord, IUserRef, TProjectStatus } from './model';
import type { ICreateProjectInput, IProjectRegistry, TCreateProjectResult } from './registry';
import { ScopeFields } from './scopes';
import type { IProjectScope, IScopeFields, TScopeWriteResult } from './scopes';

export interface IRegistryClock {
  /** ISO time of a record's creation */
  readonly now?: () => string;
  /** a new opaque identity for a record */
  readonly newId?: () => string;
}

const same = (grant: IRoleGrant, role: string, where?: string): boolean => grant.role === role && (grant.where ?? '') === (where ?? '');
const sorted = (grants: readonly IRoleGrant[]): IRoleGrant[] => [...grants].sort((a, b) => a.role.localeCompare(b.role) || (a.where ?? '').localeCompare(b.where ?? ''));

export interface IMemoryRegistryOptions extends IRegistryClock {
  /** people the registry knows from the start, by the ids given — each awaiting a first sign-in under their login */
  readonly people?: readonly IPerson[];
}

export class MemoryRegistry implements IProjectRegistry {
  /** by id */
  private readonly users = new Map<string, IUserRecord>();

  /** how providers know people: the provider's id for them (null — awaiting a first sign-in), their login there, when they last came */
  private readonly identities: { user: string; issuer: string; subject: string | null; login: string; seenAt: string | null }[] = [];

  private readonly projects = new Map<string, IProjectRecord>();

  /** projectId → the person's id → the roles they hold there */
  private readonly memberships = new Map<string, Map<string, IRoleGrant[]>>();

  /** projectId → its own roles, by name */
  private readonly ownRoles = new Map<string, Map<string, IProjectRole>>();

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

  create(input: ICreateProjectInput): Promise<TCreateProjectResult> {
    const issue = subdomainIssue(input.subdomain);
    if (issue) return Promise.resolve({ ok: false, code: 'INVALID_SUBDOMAIN', message: issue });
    const user = this.users.get(input.owner.id);
    if (!user) return Promise.resolve({ ok: false, code: 'LIMIT_REACHED', message: 'nobody the platform knows — sign in again' });
    const owned = [...this.memberships.values()].filter((members) => (members.get(user.id) ?? []).some((grant) => grant.role === OWNER)).length;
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
      mode: input.mode ?? 'shared',
      storage: input.storage ?? { bucket: null, prefix: projectPrefix(id) },
      createdAt: this.now(),
      publicOrigin: null,
      disabledDistributions: [],
      palettes: [],
      servedPalettes: [],
    };
    this.projects.set(id, project);
    this.memberships.set(id, new Map<string, IRoleGrant[]>([[user.id, [{ role: OWNER }]]]));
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

  scopes(projectId: string): Promise<IProjectScope[]> {
    return Promise.resolve(ScopeFields.sorted([...(this.scopeLists.get(projectId)?.values() ?? [])]));
  }

  scope(projectId: string, scopeId: string): Promise<IProjectScope | null> {
    const found = this.scopeLists.get(projectId)?.get(scopeId);
    return Promise.resolve(found ? { ...found } : null);
  }

  createScope(projectId: string, fields: IScopeFields): Promise<TScopeWriteResult> {
    const normalized = ScopeFields.of(fields);
    if (!normalized) return Promise.resolve({ ok: false, code: 'INVALID_SCOPE' });
    const scopes = this.scopeLists.get(projectId);
    if (!scopes) return Promise.resolve({ ok: false, code: 'NO_PROJECT' });
    if ([...scopes.values()].some((scope) => scope.title.toLowerCase() === normalized.key)) {
      return Promise.resolve({ ok: false, code: 'TITLE_TAKEN' });
    }
    const id = ScopeFields.idOf(this.newId());
    if (scopes.has(id)) return Promise.resolve({ ok: false, code: 'CONFLICT' });
    const scope: IProjectScope = { projectId, id, title: normalized.title, description: normalized.description, revision: 1, createdAt: this.now() };
    scopes.set(id, scope);
    return Promise.resolve({ ok: true, scope: { ...scope } });
  }

  updateScope(projectId: string, scopeId: string, revision: number, fields: IScopeFields): Promise<TScopeWriteResult> {
    const normalized = ScopeFields.of(fields);
    if (!normalized) return Promise.resolve({ ok: false, code: 'INVALID_SCOPE' });
    if (!Number.isSafeInteger(revision) || revision < 1) return Promise.resolve({ ok: false, code: 'CONFLICT' });
    const scopes = this.scopeLists.get(projectId);
    const previous = scopes?.get(scopeId);
    if (!previous) return Promise.resolve({ ok: false, code: 'NOT_FOUND' });
    if (revision !== previous.revision) return Promise.resolve({ ok: false, code: 'CONFLICT' });
    if ([...scopes!.values()].some((scope) => scope.id !== scopeId && scope.title.toLowerCase() === normalized.key)) {
      return Promise.resolve({ ok: false, code: 'TITLE_TAKEN' });
    }
    const scope: IProjectScope = { ...previous, title: normalized.title, description: normalized.description, revision: previous.revision + 1 };
    scopes!.set(scopeId, scope);
    return Promise.resolve({ ok: true, scope: { ...scope } });
  }

  ensureOwnPalette(projectId: string): Promise<IPaletteRecord | null> {
    const project = this.projects.get(projectId);
    if (!project) return Promise.resolve(null);
    const known = this.palettes.get(project.namespace);
    if (known && known.projectId !== projectId) return Promise.resolve(null);
    const palette = known ?? { brand: project.namespace, projectId, createdAt: this.now() };
    this.palettes.set(palette.brand, palette);
    const attached = this.attachments.get(projectId) ?? [];
    if (!attached.includes(palette.brand)) this.attachments.set(projectId, [...attached, palette.brand]);
    return Promise.resolve(palette);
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

  grant(projectId: string, user: IUserRef, role: string, where?: string): Promise<boolean> {
    const members = this.memberships.get(projectId);
    if (!members || !this.users.has(user.id) || (role === OWNER && where)) return Promise.resolve(false);
    const held = members.get(user.id) ?? [];
    if (!held.some((grant) => same(grant, role, where))) members.set(user.id, [...held, where ? { role, where } : { role }]);
    return Promise.resolve(true);
  }

  private owners(projectId: string): number {
    return [...(this.memberships.get(projectId)?.values() ?? [])].filter((grants) => grants.some((grant) => grant.role === OWNER)).length;
  }

  revoke(projectId: string, user: IUserRef, role: string, where?: string): Promise<boolean> {
    const members = this.memberships.get(projectId);
    const held = members?.get(user.id);
    if (!members || !held?.some((grant) => same(grant, role, where))) return Promise.resolve(false);
    if (role === OWNER && this.owners(projectId) <= 1) return Promise.resolve(false);
    const left = held.filter((grant) => !same(grant, role, where));
    if (left.length) members.set(user.id, left);
    else members.delete(user.id);
    return Promise.resolve(true);
  }

  removeMember(projectId: string, user: IUserRef): Promise<boolean> {
    const members = this.memberships.get(projectId);
    const held = members?.get(user.id);
    if (!members || !held?.length) return Promise.resolve(false);
    if (held.some((grant) => grant.role === OWNER) && this.owners(projectId) <= 1) return Promise.resolve(false);
    members.delete(user.id);
    return Promise.resolve(true);
  }

  roles(projectId: string): Promise<IProjectRole[]> {
    return Promise.resolve([...(this.ownRoles.get(projectId)?.values() ?? [])].sort((a, b) => a.name.localeCompare(b.name)));
  }

  setRole(projectId: string, role: IProjectRole): Promise<boolean> {
    if (!this.projects.has(projectId) || role.name === OWNER) return Promise.resolve(false);
    const own = this.ownRoles.get(projectId) ?? new Map<string, IProjectRole>();
    own.set(role.name, { name: role.name, permissions: [...role.permissions], includes: [...role.includes] });
    this.ownRoles.set(projectId, own);
    return Promise.resolve(true);
  }

  removeRole(projectId: string, name: string): Promise<boolean> {
    if (name === OWNER || !this.ownRoles.get(projectId)?.delete(name)) return Promise.resolve(false);
    // taken back from whoever held it
    const members = this.memberships.get(projectId);
    for (const [id, grants] of members ?? []) {
      const left = grants.filter((grant) => grant.role !== name);
      if (left.length) members!.set(id, left);
      else members!.delete(id);
    }
    return Promise.resolve(true);
  }

  signIn(identity: IIdentity): Promise<IUserRecord> {
    const issuer = folded(identity.issuer);
    const login = folded(identity.login);
    const at = this.now();
    const held = this.identities.find((i) => i.issuer === issuer && i.subject === identity.subject)
      // the one awaiting a first sign-in under this login: the provider's id for them is theirs now
      ?? this.identities.filter((i) => i.issuer === issuer && i.login === login && i.subject === null).sort((a, b) => a.user.localeCompare(b.user))[0]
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

  /** a new person, and the identity that awaits their first sign-in */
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
