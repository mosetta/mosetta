// The provider model: "which store, with what intent, through which connector".
// Everything derivable is COMPUTED (opsOf, clientSafe), never stored as fields: stored means drifting.

export type StoreKind = 'content' | 'public-code' | 'private-code';

export type ProviderOp = 'get' | 'conditionalGet' | 'list' | 'put' | 'delete';

export type ProviderIntent = 'read' | 'read-write';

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

export type TConnector = IWebConnector | IS3Connector;

export interface IProvider {
  /** for humans and logs; an id will arrive together with the control plane */
  readonly name: string;
  readonly store: StoreKind;
  /** a DECLARATION of intent — real rights are held by the store (credentials may grant less) */
  readonly intent: ProviderIntent;
  readonly connector: TConnector;
}

export interface IListedObject {
  readonly key: string;
  readonly size: number;
  readonly etag: string;
}

const STORES: readonly StoreKind[] = ['content', 'public-code', 'private-code'];

/** operations are derived from the connector and the intent — the provider-selection contract */
export function opsOf(provider: IProvider): ReadonlySet<ProviderOp> {
  if (provider.connector.transport === 'web') return new Set(['get', 'conditionalGet']);
  const ops: ProviderOp[] = ['get', 'conditionalGet', 'list'];
  if (provider.intent === 'read-write') ops.push('put', 'delete');
  return new Set(ops);
}

/**
 * Whether the provider may be handed to the browser. Also computed: a `web` connector has no
 * secrets by construction, and `private-code` never belongs to the client in any form.
 */
export function clientSafe(provider: IProvider): boolean {
  return provider.connector.transport === 'web' && provider.store !== 'private-code';
}

/** the browser projection of the list — what the server may hand to the client router/editor */
export function clientProjection(providers: readonly IProvider[]): IProvider[] {
  return providers.filter(clientSafe);
}

function asConnector(value: unknown): TConnector | null {
  const c = value as { transport?: unknown; url?: unknown; endpoint?: unknown; bucket?: unknown; prefix?: unknown; credentials?: unknown };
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

/**
 * Descriptor validation (e.g. of a `/__distrojs__/providers` response): a descriptor is data
 * from the network, the shape is checked in full; malformed entries are dropped silently rather
 * than crashing the consumer.
 */
export function parseProviders(value: unknown): IProvider[] {
  if (!Array.isArray(value)) return [];
  const out: IProvider[] = [];
  for (const entry of value) {
    const p = entry as { name?: unknown; store?: unknown; intent?: unknown; connector?: unknown };
    if (typeof p?.name !== 'string' || p.name === '') continue;
    if (!STORES.includes(p.store as StoreKind)) continue;
    if (p.intent !== 'read' && p.intent !== 'read-write') continue;
    const connector = asConnector(p.connector);
    if (!connector) continue;
    out.push({ name: p.name, store: p.store as StoreKind, intent: p.intent, connector });
  }
  return out;
}
