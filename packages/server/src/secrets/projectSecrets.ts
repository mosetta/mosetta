// A PROJECT'S SECRETS and plain settings: what its server modules ask for by name — the HOST's to
// keep, on any installation: the platform's on Cloudflare, an installation of its own on
// a VPS. One store for both (a flag tells them apart): a secret is sealed (./sealing.ts) and never
// shown again, a setting is kept and shown as it is.
//
// Scopes are paths — `/` (the whole project), `/<namespace>` (a distribution), `/<namespace>/<module>`
// (one server module, without its version, so a new version keeps its secrets). A module is given
// the narrowest scope that names a value, like a CSS cascade: three lookups by prefix, no tree.
import { isValidPackageName, parseTileId } from '@mosetta/runtime/naming';
import { SecretValidationError } from '../errors';
import { sealPlace } from './sealing';
import type { ISealer } from './sealing';

export interface ISecretEntry {
  readonly scope: string;
  readonly name: string;
  /** a secret: `value` is sealed; a setting: `value` is the value */
  readonly secret: boolean;
  readonly value: string;
  /** which root key sealed it (0 until a key is ever rotated) */
  readonly keyVersion: number;
  readonly updatedAt: string;
  /** `<via>:<login>` of whoever set it last */
  readonly updatedBy: string | null;
}

/** the store of entries, by project — no sealing, no rules: ProjectSecrets keeps those */
export interface ISecretsStore {
  list(projectId: string): Promise<ISecretEntry[]>;
  /** the entry set, replacing one of the same scope and name */
  put(projectId: string, entry: ISecretEntry): Promise<void>;
  remove(projectId: string, scope: string, name: string): Promise<boolean>;
  /** the entries of one name in these scopes (any order) */
  lookup(projectId: string, name: string, scopes: readonly string[]): Promise<ISecretEntry[]>;
}

const NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** the most a value may hold — a token or a key, not a file */
export const SECRET_VALUE_MAX = 8 * 1024;

export function secretNameIssue(name: string): string | null {
  return NAME_RE.test(name) ? null : 'a name is UPPER_SNAKE_CASE: a capital letter, then capitals, digits and _ (64 at most)';
}

function splitScopeBody(body: string): { readonly pkg: string; readonly tile?: string } | null {
  const start = body.startsWith('@') ? body.indexOf('/') : 0;
  if (body.startsWith('@') && start <= 1) return null;
  const slash = body.indexOf('/', body.startsWith('@') ? start + 1 : 0);
  return slash >= 0
    ? { pkg: body.slice(0, slash), tile: body.slice(slash + 1) }
    : { pkg: body };
}

/** the host's own scope (ProjectSecrets.hold): never a module's, never one a setting may name */
export const HOST_HELD_SCOPE = '/@host';

export function secretScopeIssue(scope: string): string | null {
  if (scope === '/') return null;
  if (scope === HOST_HELD_SCOPE || scope.startsWith(`${HOST_HELD_SCOPE}/`)) {
    return 'a scope is /, /<brand> or /<brand>/<tile>';
  }
  if (!scope.startsWith('/') || scope.endsWith('/') || scope.includes('//')) {
    return 'a scope is /, /<brand> or /<brand>/<tile>';
  }
  const split = splitScopeBody(scope.slice(1));
  if (!split || !isValidPackageName(split.pkg)) return 'a scope is /, /<brand> or /<brand>/<tile>';
  if (split.tile !== undefined && (split.tile.length > 128 || parseTileId(`${split.pkg}@0.0.0/${split.tile}/server`) === null)) {
    return 'a scope is /, /<brand> or /<brand>/<tile>';
  }
  return null;
}

/** the scopes a server module is given, the widest first */
export const scopesOfModule = (namespace: string, module: string): string[] => ['/', `/${namespace}`, `/${namespace}/${module}`];

/** what a person sees of an entry: a secret's value never comes back */
export interface ISecretView {
  readonly scope: string;
  readonly name: string;
  readonly secret: boolean;
  /** a setting's value; absent for a secret */
  readonly value?: string;
  readonly updatedAt: string;
  readonly updatedBy: string | null;
}

export interface ISecretInput {
  readonly scope: string;
  readonly name: string;
  readonly value: string;
  readonly secret: boolean;
}

export type TSecretSetResult = { ok: true } | { ok: false; code: 'INVALID_SECRET'; message: string };

export interface IProjectSecretsOptions {
  readonly now?: () => number;
  /** how many opened values are kept in memory, and for how long */
  readonly cacheMax?: number;
  readonly cacheMs?: number;
}

/**
 * The project secrets a host serves: set and listed by a site's owner, resolved by name for a
 * server module. Opened values are kept a short while, in this memory only — a store shared by
 * every project's modules is a place where all their keys meet, so it stays small.
 */
export class ProjectSecrets {
  private readonly opened = new Map<string, { value: string | null; at: number }>();

  private readonly now: () => number;

  private readonly cacheMax: number;

  private readonly cacheMs: number;

  constructor(private readonly store: ISecretsStore, private readonly sealer: ISealer, { now = () => Date.now(), cacheMax = 64, cacheMs = 30_000 }: IProjectSecretsOptions = {}) {
    this.now = now;
    this.cacheMax = cacheMax;
    this.cacheMs = cacheMs;
  }

  /** Root-only event adapter. The clone seals first, then the wrapped store authorizes its actual commit. */
  withStore(wrap: (store: ISecretsStore) => ISecretsStore): ProjectSecrets {
    return new ProjectSecrets(wrap(this.store), this.sealer, { now: this.now, cacheMax: 0, cacheMs: 0 });
  }

  async list(projectId: string): Promise<ISecretView[]> {
    return (await this.store.list(projectId))
      .map(({ scope, name, secret, value, updatedAt, updatedBy }) => ({ scope, name, secret, ...(secret ? {} : { value }), updatedAt, updatedBy }))
      .sort((a, b) => (a.scope === b.scope ? a.name.localeCompare(b.name) : a.scope.localeCompare(b.scope)));
  }

  async set(projectId: string, input: ISecretInput, by: string | null): Promise<TSecretSetResult> {
    const issue = secretScopeIssue(input.scope) ?? secretNameIssue(input.name)
      ?? (input.value.length > SECRET_VALUE_MAX ? `a value holds ${SECRET_VALUE_MAX} characters at most` : null);
    if (issue) return { ok: false, code: 'INVALID_SECRET', message: issue };
    const value = input.secret ? await this.sealer.seal(input.value, sealPlace(projectId, input.scope, input.name)) : input.value;
    await this.store.put(projectId, {
      scope: input.scope,
      name: input.name,
      secret: input.secret,
      value,
      keyVersion: 0,
      updatedAt: new Date(this.now()).toISOString(),
      updatedBy: by,
    });
    this.forget(projectId);
    return { ok: true };
  }

  async remove(projectId: string, scope: string, name: string): Promise<boolean> {
    const removed = await this.store.remove(projectId, scope, name);
    this.forget(projectId);
    return removed;
  }

  /** the value a module of `namespace` named `module` is given for `name` — the narrowest scope's — or null */
  async resolve(...args: [projectId: string, namespace: string, module: string, name: string]): Promise<string | null> {
    const [projectId, namespace, module, name] = args;
    if (secretNameIssue(name)) throw new SecretValidationError(`${name} is not a name a secret may have — UPPER_SNAKE_CASE`);
    if (!isValidPackageName(namespace) || namespace === '@host' || namespace.startsWith('@host/')) return null;
    const key = `${projectId}\n${namespace}/${module}\n${name}`;
    const kept = this.opened.get(key);
    if (kept && this.now() - kept.at < this.cacheMs) return kept.value;
    const scopes = scopesOfModule(namespace, module)
      .filter((scope) => scope !== HOST_HELD_SCOPE && !scope.startsWith(`${HOST_HELD_SCOPE}/`));
    const found = (await this.store.lookup(projectId, name, scopes))
      .sort((a, b) => scopes.indexOf(b.scope) - scopes.indexOf(a.scope))[0];
    const value = !found ? null : found.secret ? await this.sealer.open(found.value, sealPlace(projectId, found.scope, found.name)) : found.value;
    this.opened.delete(key);
    this.opened.set(key, { value, at: this.now() });
    if (this.opened.size > this.cacheMax) this.opened.delete(this.opened.keys().next().value!);
    return value;
  }

  /**
   * What the HOST keeps for itself (the keys of the services the site takes): sealed, in a scope no
   * module's lookup ever reaches and no setting of the site's may name.
   */
  async hold(...args: [projectId: string, name: string, value: string, by: string | null]): Promise<void> {
    const [projectId, name, value, by] = args;
    const issue = secretNameIssue(name) ?? (value.length > SECRET_VALUE_MAX ? `a value holds ${SECRET_VALUE_MAX} characters at most` : null);
    if (issue) throw new SecretValidationError(issue);
    await this.store.put(projectId, {
      scope: HOST_HELD_SCOPE,
      name,
      secret: true,
      value: await this.sealer.seal(value, sealPlace(projectId, HOST_HELD_SCOPE, name)),
      keyVersion: 0,
      updatedAt: new Date(this.now()).toISOString(),
      updatedBy: by,
    });
  }

  /** a value the host keeps for itself, or null */
  async held(projectId: string, name: string): Promise<string | null> {
    const found = (await this.store.lookup(projectId, name, [HOST_HELD_SCOPE]))[0];
    return found ? this.sealer.open(found.value, sealPlace(projectId, HOST_HELD_SCOPE, found.name)) : null;
  }

  /** the names of what the host keeps for itself */
  async heldNames(projectId: string): Promise<string[]> {
    return (await this.store.list(projectId)).filter((entry) => entry.scope === HOST_HELD_SCOPE).map((entry) => entry.name);
  }

  async release(projectId: string, name: string): Promise<boolean> {
    return this.store.remove(projectId, HOST_HELD_SCOPE, name);
  }

  /** a project's values change: what this memory opened of it goes */
  private forget(projectId: string): void {
    for (const key of [...this.opened.keys()]) if (key.startsWith(`${projectId}\n`)) this.opened.delete(key);
  }
}

/** the store in memory — tests, a host without a database */
export class MemorySecrets implements ISecretsStore {
  private readonly entries = new Map<string, Map<string, ISecretEntry>>();

  private of(projectId: string): Map<string, ISecretEntry> {
    let held = this.entries.get(projectId);
    if (!held) {
      held = new Map();
      this.entries.set(projectId, held);
    }
    return held;
  }

  list(projectId: string): Promise<ISecretEntry[]> {
    return Promise.resolve([...this.of(projectId).values()]);
  }

  put(projectId: string, entry: ISecretEntry): Promise<void> {
    this.of(projectId).set(`${entry.scope}\n${entry.name}`, entry);
    return Promise.resolve();
  }

  remove(projectId: string, scope: string, name: string): Promise<boolean> {
    return Promise.resolve(this.of(projectId).delete(`${scope}\n${name}`));
  }

  lookup(projectId: string, name: string, scopes: readonly string[]): Promise<ISecretEntry[]> {
    return Promise.resolve([...this.of(projectId).values()].filter((entry) => entry.name === name && scopes.includes(entry.scope)));
  }
}
