// STORE CAPABILITIES — how an isolate running module code reaches a store without its keys.
//
// The host (the runner's worker) holds the provider registry with credentials. An isolate gets,
// per store, an RPC stub (a Worker Loader env binding: `ctx.exports.<Entrypoint>({ props })`) and
// a provider entry naming it (`{ transport: 'capability', binding }`). The props — the real
// provider with its keys, and the granted mode — stay on the host's side: the isolate can call
// the stub, never read what is behind it. Cloudflare: "a Dynamic Worker can only access what you
// explicitly give it".
//
// This file is platform-neutral: `StoreCapabilityCore` is what the host's entrypoint class
// delegates to (the entrypoint itself extends `WorkerEntrypoint` and lives with the host), and
// `capabilityView` is how the host turns its registry into what an isolate may see.
import { ConnectorHandle } from './handle';
import type { IListedObject, IStoreConnector, IPutMeta, StoreIntent } from './model';

/** what an isolate may call on a store stub — the shape the host's entrypoint implements */
export interface IStoreCapability {
  get(key: string): Promise<Response>;
  conditionalGet(key: string, etag: string | null): Promise<Response>;
  list(prefix: string): Promise<IListedObject[]>;
  put(key: string, body: string | Uint8Array, meta?: IPutMeta): Promise<Response>;
  delete(key: string): Promise<Response>;
}

/** what the host grants: one provider of its registry, in one mode — the stub's props */
export interface ICapabilityGrant {
  readonly provider: IStoreConnector;
  readonly mode: StoreIntent;
  /**
   * Only what is PUBLISHED of a content store: a draft is neither read nor listed. The grant of
   * an isolate that runs every block of a site (ADR-0052) — a block of anyone's library must not
   * read the drafts of the project it renders.
   */
  readonly published?: boolean;
}

/** a draft of the content store: `<pages|prefabs>/<name>/drafts/…` */
export function isDraftKey(key: string): boolean {
  const parts = key.split('/');
  return parts.length >= 3 && (parts[0] === 'pages' || parts[0] === 'prefabs') && parts[2] === 'drafts';
}

/** how a host turns a grant into something an isolate's env can carry (an RPC stub) */
export type TCapabilityGrant = (grant: ICapabilityGrant) => unknown;

/** a request the capability refuses — the key is not a plain store key, or the mode forbids it */
export class CapabilityError extends Error {}

/**
 * A store key as a capability accepts it: relative, `/`-separated, no empty, `.` or `..` segment.
 * An object address is built as `<endpoint><bucket>/<prefix><key>` with every segment
 * percent-encoded (`encodeKey`) — so an escaped `%2e%2e` or `%2F` stays inert (`%252e…`), while
 * a LITERAL `..` segment would be folded away by the URL parser: `a/../../other-project/x` leaves
 * the granted folder. Escapes are legitimate (a publish marker is `<encodeURIComponent(route)>~…`);
 * a backslash or a control character has no business in a key.
 */
export function safeStoreKey(key: string, { allowEmpty = false, allowTrailingSlash = false } = {}): string {
  if (typeof key !== 'string') throw new CapabilityError('store key: not a string');
  if (key === '') {
    if (allowEmpty) return key;
    throw new CapabilityError('store key: empty');
  }
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f]/.test(key)) throw new CapabilityError(`store key: forbidden character in "${key}"`);
  if (key.startsWith('/')) throw new CapabilityError(`store key: absolute "${key}"`);
  const body = allowTrailingSlash && key.endsWith('/') ? key.slice(0, -1) : key;
  for (const segment of body.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new CapabilityError(`store key: unsafe segment in "${key}"`);
    }
  }
  return key;
}

/**
 * The HOST side of a store capability: the granted provider (keys included) and mode. Every call
 * is checked — the key is a plain store key, a write needs a read-write grant — and then goes
 * through an ordinary provider handle, which signs it and keeps it inside the provider's folder.
 */
/** Root-owned personal originals remain private archives; no runtime adoption or aliases. */
export function isPersonalMemoryKey(key: string): boolean {
  return key === 'conversations' || key.startsWith('conversations/') || key === 'task.json' || key === 'onboarding.json';
}

const privateMediaKey = (key: string) => key === '__mosetta_media__' || key.startsWith('__mosetta_media__/');

export class StoreCapabilityCore implements IStoreCapability {
  // TRUE private fields: the grant holds the keys, and a `#` field is invisible to anything that
  // walks the object — JSON, structured clone, a curious `Object.keys`
  readonly #grant: ICapabilityGrant;

  readonly #handle: ConnectorHandle;

  constructor(grant: ICapabilityGrant, fetchImpl?: typeof fetch) {
    this.#grant = grant;
    this.#handle = new ConnectorHandle(grant.provider, fetchImpl);
  }

  get(key: string): Promise<Response> {
    return this.#handle.get(this.#readable(safeStoreKey(key)));
  }

  conditionalGet(key: string, etag: string | null): Promise<Response> {
    return this.#handle.conditionalGet(this.#readable(safeStoreKey(key)), etag);
  }

  async list(prefix: string): Promise<IListedObject[]> {
    if (privateMediaKey(prefix)) return [];
    const listed = await this.#handle.list(this.#readable(safeStoreKey(prefix, { allowEmpty: true, allowTrailingSlash: true })));
    return listed.filter((o) => !privateMediaKey(o.key) && !(this.#grant.provider.store === 'content' && isPersonalMemoryKey(o.key))
      && !(this.#grant.published && isDraftKey(o.key)));
  }

  put(key: string, body: string | Uint8Array, meta: IPutMeta = {}): Promise<Response> {
    this.#writable();
    if (privateMediaKey(safeStoreKey(key)) || this.#grant.provider.store === 'media') throw new CapabilityError('Media writes require Root media commands');
    return this.#handle.put(this.#readable(safeStoreKey(key)), body, meta);
  }

  delete(key: string): Promise<Response> {
    this.#writable();
    if (privateMediaKey(safeStoreKey(key)) || this.#grant.provider.store === 'media') throw new CapabilityError('Media writes require Root media commands');
    return this.#handle.delete(this.#readable(safeStoreKey(key)));
  }

  /** a published-only grant refuses a draft before any request is made */
  #readable(key: string): string {
    if (privateMediaKey(key)) throw new CapabilityError('Private media requires Root media commands');
    const mediaConnector = this.#grant.provider.connector;
    if (mediaConnector.transport === 'web') {
      const base = new URL(mediaConnector.url); const target = new URL(mediaConnector.url + key);
      if (!target.pathname.startsWith(base.pathname)) throw new CapabilityError('Store key left its provider');
      let effective: string; try {
        effective = decodeURIComponent(target.pathname.slice(base.pathname.length)).replace(/^\/+/, '');
      } catch {
        throw new CapabilityError('Invalid store key');
      }
      if (privateMediaKey(effective)) throw new CapabilityError('Private media requires Root media commands');
    }
    if (this.#grant.provider.store === 'content') {
      let addressed = key;
      const connector = this.#grant.provider.connector;
      if (connector.transport === 'web') {
        // HTTP normalizes encoded dot segments and the destination decodes its object path.
        // Validate that effective key too; S3 encodes literal percent characters itself.
        const base = new URL(connector.url);
        const target = new URL(connector.url + key);
        if (!target.pathname.startsWith(base.pathname)) throw new CapabilityError('Managed content key left its provider');
        try {
          addressed = decodeURIComponent(target.pathname.slice(base.pathname.length)).replace(/^\/+/, '');
        } catch {
          throw new CapabilityError('Invalid managed content key');
        }
      }
      if (isPersonalMemoryKey(addressed)) throw new CapabilityError('Personal memory requires its private Root port');
    }
    if (this.#grant.published && isDraftKey(key)) throw new CapabilityError(`store "${this.#grant.provider.name}": drafts are not granted`);
    return key;
  }

  #writable(): void {
    if (this.#grant.mode !== 'read-write') throw new CapabilityError(`store "${this.#grant.provider.name}": read-only capability`);
  }
}

/** the env names capabilities arrive under: one per registry entry, by position */
export const capabilityBinding = (index: number): string => `STORE_${index}`;
const BINDING_RE = /^STORE_(\d+)$/;

/** the registry position a capability binding name stands for, or null */
export function registryIndexOf(binding: string): number | null {
  const hit = BINDING_RE.exec(binding);
  return hit ? Number(hit[1]) : null;
}

/**
 * The env names of what a host grants SERVER ACTIONS only (`GRANT_<i>`, by position in the host's
 * list): stores the actions write on the host's behalf — a platform's API publishing into code
 * stores — that the runner itself never reads its modules from. An action finds such a grant by
 * the provider's name.
 */
export const actionGrantBinding = (index: number): string => `GRANT_${index}`;
const GRANT_RE = /^GRANT_(\d+)$/;

/** the action-grant position a binding name stands for, or null */
export function actionGrantIndexOf(binding: string): number | null {
  const hit = GRANT_RE.exec(binding);
  return hit ? Number(hit[1]) : null;
}

/** the mode an isolate gets: never more than the provider's own intent, never more than asked */
export function effectiveMode(provider: IStoreConnector, mode: StoreIntent): StoreIntent {
  return mode === 'read-write' && provider.intent === 'read-write' ? 'read-write' : 'read';
}

/**
 * What an isolate may see of the host's registry: `web` entries as they are (an address, no
 * secret), every other entry replaced by a capability reference — and the stubs to put next to
 * it in the isolate's env. `mode` caps what the stubs allow.
 */
export function capabilityView(
  registry: readonly IStoreConnector[],
  mode: StoreIntent,
  grant: TCapabilityGrant,
): { providers: IStoreConnector[]; bindings: Record<string, unknown> } {
  const providers: IStoreConnector[] = [];
  const bindings: Record<string, unknown> = {};
  registry.forEach((provider, index) => {
    if (provider.connector.transport === 'web' && provider.store !== 'content') {
      providers.push(provider);
      return;
    }
    const binding = capabilityBinding(index);
    const granted = effectiveMode(provider, mode);
    providers.push({ name: provider.name, store: provider.store, intent: granted, connector: { transport: 'capability', binding } });
    bindings[binding] = grant({ provider, mode: granted });
  });
  return { providers, bindings };
}
