// A short-lived cache in front of any registry — the hot path (every request finds its project by
// host) must not wait on a database. It is a WRAPPER over the port, not part of an adapter: swap
// the database, keep the cache.
//
// `bySubdomain` is cached: a found project for `ttlMs`, an unknown subdomain for the much
// shorter `missTtlMs` — a project created a moment ago must not answer 404 for long. So are a
// project's `members` (who may edit — asked by every editor request) for `membersTtlMs`: a member
// removed elsewhere loses the editor that much later. A mutation through this wrapper drops what
// it cached; a mutation elsewhere (another isolate) shows after the TTL at the latest.
import type { IMember, IMembership, IPaletteRecord, IProjectRecord, IUserRecord, IUserRef, TProjectStatus, TRole } from './model';
import type { ICreateProjectInput, IProjectRegistry, TCreateProjectResult } from './registry';

export interface ICacheOptions {
  readonly ttlMs?: number;
  readonly missTtlMs?: number;
  readonly membersTtlMs?: number;
  readonly now?: () => number;
}

export class CachedRegistry implements IProjectRegistry {
  private readonly cache = new Map<string, { at: number; value: IProjectRecord | null }>();

  private readonly memberLists = new Map<string, { at: number; value: Promise<IMember[]> }>();

  private readonly membersTtlMs: number;

  private readonly ttlMs: number;

  private readonly missTtlMs: number;

  private readonly now: () => number;

  constructor(private readonly inner: IProjectRegistry, { ttlMs = 30_000, missTtlMs = 2_000, membersTtlMs = 10_000, now = Date.now }: ICacheOptions = {}) {
    this.ttlMs = ttlMs;
    this.membersTtlMs = membersTtlMs;
    this.missTtlMs = missTtlMs;
    this.now = now;
  }

  async bySubdomain(subdomain: string): Promise<IProjectRecord | null> {
    const hit = this.cache.get(subdomain);
    if (hit && this.now() - hit.at < (hit.value ? this.ttlMs : this.missTtlMs)) return hit.value;
    const value = await this.inner.bySubdomain(subdomain);
    this.cache.set(subdomain, { at: this.now(), value });
    return value;
  }

  byId(id: string): Promise<IProjectRecord | null> {
    return this.inner.byId(id);
  }

  byNamespace(namespace: string): Promise<IProjectRecord | null> {
    return this.inner.byNamespace(namespace);
  }

  async create(input: ICreateProjectInput): Promise<TCreateProjectResult> {
    const result = await this.inner.create(input);
    this.cache.clear();
    return result;
  }

  async setStatus(id: string, status: TProjectStatus): Promise<boolean> {
    const result = await this.inner.setStatus(id, status);
    this.cache.clear();
    return result;
  }

  async remove(id: string): Promise<boolean> {
    const result = await this.inner.remove(id);
    this.cache.clear();
    this.memberLists.clear();
    return result;
  }

  async setPublicOrigin(id: string, origin: string | null): Promise<boolean> {
    const result = await this.inner.setPublicOrigin(id, origin);
    this.cache.clear();
    return result;
  }

  async setIcon(id: string, icon: string | null): Promise<boolean> {
    const result = await this.inner.setIcon(id, icon);
    this.cache.clear();
    return result;
  }

  async setDisabledDistributions(id: string, namespaces: readonly string[]): Promise<boolean> {
    const result = await this.inner.setDisabledDistributions(id, namespaces);
    this.cache.clear();
    return result;
  }

  palette(brand: string): Promise<IPaletteRecord | null> {
    return this.inner.palette(brand);
  }

  async ensureOwnPalette(projectId: string): Promise<IPaletteRecord | null> {
    const result = await this.inner.ensureOwnPalette(projectId);
    this.cache.clear();
    return result;
  }

  async attachServed(projectId: string, brand: string, servedBy: string): Promise<boolean> {
    const result = await this.inner.attachServed(projectId, brand, servedBy);
    this.cache.clear();
    return result;
  }

  async detachServed(projectId: string, brand: string): Promise<void> {
    await this.inner.detachServed(projectId, brand);
    this.cache.clear();
  }

  listFor(user: IUserRef): Promise<IMembership[]> {
    return this.inner.listFor(user);
  }

  members(projectId: string): Promise<IMember[]> {
    const hit = this.memberLists.get(projectId);
    if (hit && this.now() - hit.at < this.membersTtlMs) return hit.value;
    // the promise is kept, so requests arriving together ask once; a failure is not kept
    const value = this.inner.members(projectId);
    this.memberLists.set(projectId, { at: this.now(), value });
    value.catch(() => this.memberLists.delete(projectId));
    if (this.memberLists.size > 256) this.memberLists.delete(this.memberLists.keys().next().value!);
    return value;
  }

  async setMember(projectId: string, user: IUserRef, role: TRole): Promise<boolean> {
    const result = await this.inner.setMember(projectId, user, role);
    this.memberLists.delete(projectId);
    return result;
  }

  async removeMember(projectId: string, user: IUserRef): Promise<boolean> {
    const result = await this.inner.removeMember(projectId, user);
    this.memberLists.delete(projectId);
    return result;
  }

  ensureUser(user: IUserRef): Promise<IUserRecord> {
    return this.inner.ensureUser(user);
  }

  user(user: IUserRef): Promise<IUserRecord | null> {
    return this.inner.user(user);
  }

  setProjectLimit(user: IUserRef, limit: number): Promise<IUserRecord> {
    return this.inner.setProjectLimit(user, limit);
  }
}
