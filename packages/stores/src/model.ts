import { isValidPackageName } from '@mosetta/core/naming';

/**
 * @doc Storage ports and connectors
 *
 * Every site storage relationship is declared as an `IStoreConnector`: which `store` (`content`,
 * `public-code`, `private-code`, or `media`), what `intent` (`read` or `read-write`), and which
 * `connector` transport reaches it (`web`, `s3`, or `capability`). Derived permissions (`opsOf`)
 * and browser visibility (`clientSafe` / `clientProjection`) are computed from the transport and
 * store kind rather than stored as fields that could drift.
 *
 * Connector selection distinguishes read-only public HTTP (`web`: `get` / `conditionalGet`),
 * full-operation S3-compatible object stores (`s3`: path-style addressing with AWS SigV4 using
 * fixed `REGION = 'auto'` for portability across Cloudflare R2, Garage, and MinIO), and
 * host-granted RPC capabilities (`capability`).
 *
 * Isolates executing tile or server-action code never receive raw S3 credentials or bucket
 * addresses: the host binds a scoped capability stub (`ICapabilityConnector`) into the isolate
 * environment and enforces store boundaries and read/write rights outside the isolate.
 */
// Store connectors: "which store, with what intent, through which connector" (the package keeps its
// old name, @mosetta/stores; the type is IStoreConnector).
// Everything derivable is COMPUTED (opsOf, clientSafe), never stored as fields: stored means drifting.

/**
 * - content: pages, drafts, the project config — what editors write
 * - public-code / private-code: a tile host's stores — tile side artifacts and descriptors
 * - media: files editors upload, served publicly. Optional: without one, uploads go to
 *   public-code (a project that owns its distribution); with one, they go to the project's own
 *   media folder — a shared distribution's code folder is nobody's to upload into.
 */
export type TStoreKind = 'content' | 'public-code' | 'private-code' | 'media';

export type TStoreOp = 'get' | 'conditionalGet' | 'list' | 'put' | 'delete';

export type TStoreIntent = 'read' | 'read-write';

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
  readonly store: TStoreKind;
  /** a DECLARATION of intent — real rights are held by the store (credentials may grant less) */
  readonly intent: TStoreIntent;
  readonly connector: TConnector;
  /**
   * The TILE HOST a code store belongs to: a site's tiles may come from several — the platform's,
   * a project's tile palette, another vendor's — each a public and a private store under one key.
   * Absent — the primary tile host's. (`source` is the wire name.)
   */
  readonly source?: string;
  /**
   * Optional allow-list of palette package names exposed from a shared project code store.
   * Absent — every palette in the host's `index.json` is visible.
   */
  readonly palettes?: readonly string[];
}

/** what a tile host's key may be */
const SOURCE_RE = /^[a-z0-9][a-z0-9._/-]{0,127}$/;
const DRAFT_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function isValidSource(source: unknown): source is string {
  if (typeof source !== 'string' || source === '') return false;
  if (source.startsWith('@')) {
    if (isValidPackageName(source)) return true;
    const draftsIdx = source.indexOf('/drafts/');
    if (draftsIdx <= 0) return false;
    const pkg = source.slice(0, draftsIdx);
    const draft = source.slice(draftsIdx + '/drafts/'.length);
    return isValidPackageName(pkg) && DRAFT_SEGMENT_RE.test(draft) && !draft.includes('..');
  }
  if (source.includes('..') || source.includes('//') || source.endsWith('/')) return false;
  if (!source.includes('/') && source.endsWith('.')) return false;
  return SOURCE_RE.test(source);
}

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

const STORES: readonly TStoreKind[] = ['content', 'public-code', 'private-code', 'media'];

/** operations are derived from the connector and the intent — the provider-selection contract */
export function opsOf(provider: IStoreConnector): ReadonlySet<TStoreOp> {
  if (provider.connector.transport === 'web') return new Set(['get', 'conditionalGet']);
  // s3 and capability alike: listing and reads; writes only with a read-write intent (a
  // capability's host enforces the same on its side — the intent here only steers selection)
  const ops: TStoreOp[] = ['get', 'conditionalGet', 'list'];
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

interface IRawConnector {
  readonly transport?: unknown;
  readonly url?: unknown;
  readonly endpoint?: unknown;
  readonly bucket?: unknown;
  readonly prefix?: unknown;
  readonly credentials?: unknown;
  readonly binding?: unknown;
}

function parseS3Credentials(value: unknown): IS3Credentials | null | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object') return null;
  const creds = value as { accessKeyId?: unknown; secretAccessKey?: unknown };
  if (typeof creds.accessKeyId !== 'string' || typeof creds.secretAccessKey !== 'string') return null;
  return { accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey };
}

function parseS3Connector(raw: IRawConnector): IS3Connector | null {
  if (typeof raw.endpoint !== 'string' || raw.endpoint === '') return null;
  if (typeof raw.bucket !== 'string' || raw.bucket === '') return null;
  if (raw.prefix !== undefined && (typeof raw.prefix !== 'string' || (raw.prefix !== '' && !raw.prefix.endsWith('/')))) return null;
  const credentials = parseS3Credentials(raw.credentials);
  if (credentials === null) return null;
  return {
    transport: 's3',
    endpoint: raw.endpoint,
    bucket: raw.bucket,
    ...(typeof raw.prefix === 'string' && raw.prefix !== '' ? { prefix: raw.prefix } : {}),
    ...(credentials ? { credentials } : {}),
  };
}

function asConnector(value: unknown): TConnector | null {
  const c = value as IRawConnector | null | undefined;
  if (c?.transport === 'capability') {
    return typeof c.binding === 'string' && /^[A-Z][A-Z0-9_]*$/.test(c.binding) ? { transport: 'capability', binding: c.binding } : null;
  }
  if (c?.transport === 'web') {
    return typeof c.url === 'string' && c.url !== '' ? { transport: 'web', url: c.url } : null;
  }
  if (c?.transport === 's3') return parseS3Connector(c);
  return null;
}

/** the stub a capability connector was bound to (see parseStoreConnectors) — never serialized */
const STUBS = new WeakMap<ICapabilityConnector, unknown>();

/** the stub behind a capability connector, or undefined when it was parsed without bindings */
export function stubOf(connector: ICapabilityConnector): unknown {
  return STUBS.get(connector);
}

function parsePalettesList(raw: unknown): readonly string[] | null | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.every((brand) => isValidPackageName(brand))) return null;
  return [...new Set(raw as string[])];
}

function bindConnectorStub(connector: IStoreConnector['connector'], bindings?: Record<string, unknown>): boolean {
  if (connector.transport !== 'capability') return true;
  const stub = bindings?.[connector.binding];
  if (!stub) return false;
  STUBS.set(connector, stub);
  return true;
}

function parseConnectorEntry(entry: unknown, bindings?: Record<string, unknown>): IStoreConnector | null {
  const p = entry as { name?: unknown; store?: unknown; intent?: unknown; connector?: unknown; source?: unknown; palettes?: unknown } | null | undefined;
  if (typeof p?.name !== 'string' || p.name === '') return null;
  if (!STORES.includes(p.store as TStoreKind)) return null;
  if (p.intent !== 'read' && p.intent !== 'read-write') return null;
  // a store of a source whose key is malformed is dropped whole — never taken for the host's
  if (p.source !== undefined && !isValidSource(p.source)) return null;
  const palettes = parsePalettesList(p.palettes);
  if (palettes === null) return null;
  const connector = asConnector(p.connector);
  if (!connector || !bindConnectorStub(connector, bindings)) return null;
  return {
    name: p.name,
    store: p.store as TStoreKind,
    intent: p.intent,
    connector,
    ...(typeof p.source === 'string' ? { source: p.source } : {}),
    ...(palettes ? { palettes } : {}),
  };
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
    const parsed = parseConnectorEntry(entry, bindings);
    if (parsed) out.push(parsed);
  }
  return out;
}
