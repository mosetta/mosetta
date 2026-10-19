// Store connectors: "which store, with what intent, through which connector" (the package keeps its
// old name, @mosetta/provider; the type is IStoreConnector).
// Everything derivable is COMPUTED (opsOf, clientSafe), never stored as fields: stored means drifting.

/**
 * - content: pages, drafts, the project config — what editors write
 * - public-code / private-code: a tile host's stores — tile side artifacts and descriptors
 * - media: files editors upload, served publicly. Optional: without one, uploads go to
 *   public-code (a project that owns its distribution); with one, they go to the project's own
 *   media folder — a shared distribution's code folder is nobody's to upload into.
 */
export type StoreKind = 'content' | 'public-code' | 'private-code' | 'media';

export type StoreOp = 'get' | 'conditionalGet' | 'list' | 'put' | 'delete';

export type StoreIntent = 'read' | 'read-write';

/** plain fetch against a base URL: get + conditionalGet, no listing, no writes */
export interface IWebConnector {
  readonly transport: 'web';
  readonly url: string;
}

export interface IS3Credentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

/**
 * An S3-like API (real S3/R2 or the dev imitation): all five operations. Path-style addressing:
 * `endpoint` is the host WITHOUT the bucket (`https://<account>.r2.cloudflarestorage.com/`), an
 * object is `<endpoint><bucket>/<key>`. In the dev imitation bucket names match the stores
 * (`content`/`private-code`/…); real buckets can be named anything.
 */
export interface IS3Connector {
  readonly transport: 's3';
  readonly endpoint: string;
  readonly bucket: string;
  /**
   * A key prefix inside the bucket (`fluencypal/`): one bucket serves several projects, each
   * under its own folder. Ends with a slash; the handle prepends it to every key and strips it
   * from listings, so consumers keep talking in store-relative keys.
   */
  readonly prefix?: string;
  readonly credentials?: IS3Credentials;
}

/**
 * A store reached through a CAPABILITY the host handed in — an RPC stub in the isolate's env under
 * `binding`. No address, no keys: the host holds both, and the stub does only what the host
 * granted (read, or read and write) inside the store it was granted for (see capability.ts).
 * This is how an isolate running module code touches a store: the keys never enter it.
 */
export interface ICapabilityConnector {
  readonly transport: 'capability';
  /** the env name the stub arrives under */
  readonly binding: string;
}

export type TConnector = IWebConnector | IS3Connector | ICapabilityConnector;

export interface IStoreConnector {
  /** for humans and logs; an id will arrive together with the control plane */
  readonly name: string;
  readonly store: StoreKind;
  /** a DECLARATION of intent — real rights are held by the store (credentials may grant less) */
  readonly intent: StoreIntent;
  readonly connector: TConnector;
  /**
   * The TILE HOST a code store belongs to: a site's tiles may come from several — the platform's,
   * a project's tile palette, another vendor's — each a public and a private store under one key.
   * Absent — the primary tile host's. (`source` is the wire name.)
   */
  readonly source?: string;
}

/** what a tile host's key may be */
const SOURCE_RE = /^[a-z0-9][a-z0-9._/-]{0,127}$/;

export interface IListedObject {
  readonly key: string;
  readonly size: number;
  readonly etag: string;
}

/**
 * What a write says besides its bytes: the content type and the cache policy stored with the
 * object, and a CONDITION — `ifMatch` (an ETag as the store gave it: written only over exactly that
 * object) or `ifNoneMatch: '*'` (written only where nothing is). A write whose condition fails is
 * answered 412 and changes nothing: that is how two writers of one object learn of each other.
 */
export interface IPutMeta {
  readonly contentType?: string;
  readonly cacheControl?: string;
  readonly ifMatch?: string;
  readonly ifNoneMatch?: '*';
}

const STORES: readonly StoreKind[] = ['content', 'public-code', 'private-code', 'media'];

/** operations are derived from the connector and the intent — the provider-selection contract */
export function opsOf(provider: IStoreConnector): ReadonlySet<StoreOp> {
  if (provider.connector.transport === 'web') return new Set(['get', 'conditionalGet']);
  // s3 and capability alike: listing and reads; writes only with a read-write intent (a
  // capability's host enforces the same on its side — the intent here only steers selection)
  const ops: StoreOp[] = ['get', 'conditionalGet', 'list'];
  if (provider.intent === 'read-write') ops.push('put', 'delete');
  return new Set(ops);
}

/**
 * Whether the provider may be handed to the browser. Also computed: a `web` connector has no
 * secrets by construction, and `private-code` never belongs to the client in any form.
 */
export function clientSafe(provider: IStoreConnector): boolean {
  return provider.connector.transport === 'web' && provider.store !== 'private-code';
}

/** the browser projection of the list — what the server may hand to the client router/editor */
export function clientProjection(providers: readonly IStoreConnector[]): IStoreConnector[] {
  return providers.filter(clientSafe);
}

function asConnector(value: unknown): TConnector | null {
  const c = value as { transport?: unknown; url?: unknown; endpoint?: unknown; bucket?: unknown; prefix?: unknown; credentials?: unknown; binding?: unknown };
  if (c?.transport === 'capability') {
    return typeof c.binding === 'string' && /^[A-Z][A-Z0-9_]*$/.test(c.binding) ? { transport: 'capability', binding: c.binding } : null;
  }
  if (c?.transport === 'web') {
    return typeof c.url === 'string' && c.url !== '' ? { transport: 'web', url: c.url } : null;
  }
  if (c?.transport === 's3') {
    if (typeof c.endpoint !== 'string' || c.endpoint === '') return null;
    if (typeof c.bucket !== 'string' || c.bucket === '') return null;
    if (c.prefix !== undefined && (typeof c.prefix !== 'string' || (c.prefix !== '' && !c.prefix.endsWith('/')))) return null;
    const creds = c.credentials as { accessKeyId?: unknown; secretAccessKey?: unknown } | undefined;
    if (creds !== undefined && (typeof creds?.accessKeyId !== 'string' || typeof creds?.secretAccessKey !== 'string')) return null;
    return {
      transport: 's3',
      endpoint: c.endpoint,
      bucket: c.bucket,
      ...(typeof c.prefix === 'string' && c.prefix !== '' ? { prefix: c.prefix } : {}),
      ...(creds ? { credentials: { accessKeyId: creds.accessKeyId as string, secretAccessKey: creds.secretAccessKey as string } } : {}),
    };
  }
  return null;
}

/** the stub a capability connector was bound to (see parseStoreConnectors) — never serialized */
const STUBS = new WeakMap<ICapabilityConnector, unknown>();

/** the stub behind a capability connector, or undefined when it was parsed without bindings */
export function stubOf(connector: ICapabilityConnector): unknown {
  return STUBS.get(connector);
}

/**
 * Descriptor validation (e.g. of a `/__mosetta__/providers` response): a descriptor is data
 * from the network, the shape is checked in full; malformed entries are dropped silently rather
 * than crashing the consumer.
 *
 * `bindings` — the isolate's env: a capability connector is bound to the stub under its name
 * here, and an entry whose stub is missing is dropped (a capability that was not granted is no
 * provider at all). The stub is kept aside, not on the object: the provider list travels on as
 * data (a router hands it to an action's verdict), and a stub has no business being serialized.
 */
export function parseStoreConnectors(value: unknown, bindings?: Record<string, unknown>): IStoreConnector[] {
  if (!Array.isArray(value)) return [];
  const out: IStoreConnector[] = [];
  for (const entry of value) {
    const p = entry as { name?: unknown; store?: unknown; intent?: unknown; connector?: unknown; source?: unknown };
    if (typeof p?.name !== 'string' || p.name === '') continue;
    if (!STORES.includes(p.store as StoreKind)) continue;
    if (p.intent !== 'read' && p.intent !== 'read-write') continue;
    // a store of a source whose key is malformed is dropped whole — never taken for the host's
    if (p.source !== undefined && (typeof p.source !== 'string' || !SOURCE_RE.test(p.source))) continue;
    const connector = asConnector(p.connector);
    if (!connector) continue;
    if (connector.transport === 'capability') {
      const stub = bindings?.[connector.binding];
      if (!stub) continue;
      STUBS.set(connector, stub);
    }
    out.push({ name: p.name, store: p.store as StoreKind, intent: p.intent, connector, ...(typeof p.source === 'string' ? { source: p.source } : {}) });
  }
  return out;
}
