// The registry in memory — for unit tests and anything that needs a registry without a database.
// Single-threaded JS makes every operation atomic by construction.
import { asDisabledDistributions, asIconAddress, asPublicOrigin, limitOf, normalizeUser, projectPrefix, subdomainIssue, userKey } from './model';
import type { IMember, IMembership, IPaletteRecord, IProjectRecord, IUserRecord, IUserRef, TProjectStatus, TRole } from './model';
import type { ICreateProjectInput, IProjectRegistry, TCreateProjectResult } from './registry';

export interface IRegistryClock {
  /** ISO time of a record's creation */
  readonly now?: () => string;
  /** a new project id */
  readonly newId?: () => string;
}

export class MemoryRegistry implements IProjectRegistry {
  private readonly users = new Map<string, IUserRecord>();

  private readonly projects = new Map<string, IProjectRecord>();

  /** projectId → userKey → membership */
  private readonly memberships = new Map<string, Map<string, IMember>>();

  private readonly palettes = new Map<string, IPaletteRecord>();

  /** project → the palettes it takes as services, by brand → their publisher */
  private readonly served = new Map<string, Map<string, string>>();

  /** projectId → the brands attached, in order */
  private readonly attachments = new Map<string, string[]>();

  private readonly now: () => string;

  private readonly newId: () => string;

  constructor({ now = () => new Date().toISOString(), newId = () => crypto.randomUUID() }: IRegistryClock = {}) {
    this.now = now;
    this.newId = newId;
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
    const owner = normalizeUser(input.owner);
    const user = this.users.get(userKey(owner));
    const owned = [...this.memberships.values()].filter((members) => members.get(userKey(owner))?.role === 'owner').length;
    const limit = user ? user.projectLimit : limitOf(input.newcomerLimit);
    if (owned >= limit) {
      return Promise.resolve({ ok: false, code: 'LIMIT_REACHED', message: `${owner.login} may own ${limit} project(s)` });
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
      icon: null,
      disabledDistributions: [],
      palettes: [],
      servedPalettes: [],
    };
    this.projects.set(id, project);
    this.memberships.set(id, new Map([[userKey(owner), { user: owner, role: 'owner' }]]));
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

  setIcon(id: string, icon: string | null): Promise<boolean> {
    const project = this.projects.get(id);
    const value = icon === null ? null : asIconAddress(icon);
    if (!project || (icon !== null && value === null)) return Promise.resolve(false);
    this.projects.set(id, { ...project, icon: value });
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
    const key = userKey(user);
    const out: IMembership[] = [];
    for (const [id, members] of this.memberships) {
      const member = members.get(key);
      const project = this.projects.get(id);
      if (member && project) out.push({ project, role: member.role });
    }
    return Promise.resolve(out.sort((a, b) => b.project.createdAt.localeCompare(a.project.createdAt) || a.project.subdomain.localeCompare(b.project.subdomain)));
  }

  members(projectId: string): Promise<IMember[]> {
    return Promise.resolve([...(this.memberships.get(projectId)?.values() ?? [])]
      .sort((a, b) => userKey(a.user).localeCompare(userKey(b.user))));
  }

  setMember(projectId: string, user: IUserRef, role: TRole): Promise<boolean> {
    const members = this.memberships.get(projectId);
    if (!members) return Promise.resolve(false);
    const normalized = normalizeUser(user);
    members.set(userKey(normalized), { user: normalized, role });
    return Promise.resolve(true);
  }

  removeMember(projectId: string, user: IUserRef): Promise<boolean> {
    const members = this.memberships.get(projectId);
    const member = members?.get(userKey(user));
    if (!members || !member) return Promise.resolve(false);
    const owners = [...members.values()].filter((m) => m.role === 'owner').length;
    if (member.role === 'owner' && owners <= 1) return Promise.resolve(false);
    members.delete(userKey(user));
    return Promise.resolve(true);
  }

  ensureUser(user: IUserRef): Promise<IUserRecord> {
    const normalized = normalizeUser(user);
    const key = userKey(normalized);
    const known = this.users.get(key);
    if (known) return Promise.resolve(known);
    const created: IUserRecord = { ...normalized, projectLimit: 0, createdAt: this.now() };
    this.users.set(key, created);
    return Promise.resolve(created);
  }

  user(user: IUserRef): Promise<IUserRecord | null> {
    return Promise.resolve(this.users.get(userKey(user)) ?? null);
  }

  async setProjectLimit(user: IUserRef, limit: number): Promise<IUserRecord> {
    const known = await this.ensureUser(user);
    const updated: IUserRecord = { ...known, projectLimit: limitOf(limit) };
    this.users.set(userKey(known), updated);
    return updated;
  }
}
