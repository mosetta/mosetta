import { parseListing } from './listing';
import { opsOf, stubOf } from './model';
import { encodeKey, presignUrl, signRequest } from './sigv4';
import type { IStoreCapability } from './capability';
import type { IListedObject, IProvider, IPutMeta, IS3Credentials, ProviderOp } from './model';

// A handle is five operations over a concrete connector. The provider is a dumb pipe: mapping
// statuses to domain errors and policy (revision rules) live with the consumer, ABOVE the
// transport. If the s3 connector has credentials, every request is SigV4-signed: the same
// signing code works against the dev imitation and real R2/S3. A CAPABILITY connector has
// neither address nor keys: every operation is a call on the stub the host granted (capability.ts).

/** an operation the provider does not have was requested — a SELECTION error, not a network one */
export class ProviderOpError extends Error {
  constructor(provider: IProvider, op: ProviderOp) {
    super(`provider "${provider.name}" (${provider.store}, ${provider.connector.transport}) does not support "${op}"`);
  }
}

export class ProviderHandle {
  readonly ops: ReadonlySet<ProviderOp>;

  private readonly fetchImpl: typeof fetch;

  constructor(
    readonly provider: IProvider,
    fetchImpl?: typeof fetch,
  ) {
    this.ops = opsOf(provider);
    // bind to globalThis — workerd is strict about method-call invocation of the global fetch
    this.fetchImpl = (fetchImpl ?? fetch).bind(globalThis);
  }

  get(key: string): Promise<Response> {
    this.require('get');
    const stub = this.capability();
    if (stub) return stub.get(key);
    return this.send('GET', this.urlFor(key));
  }

  /** conditional read: a 304 on ETag match is returned as is — revalidation is the consumer's job */
  conditionalGet(key: string, etag: string | null): Promise<Response> {
    this.require('conditionalGet');
    const stub = this.capability();
    if (stub) return stub.conditionalGet(key, etag);
    return this.send('GET', this.urlFor(key), undefined, etag ? { 'If-None-Match': etag } : {});
  }

  /**
   * ALL keys under a prefix: `ListObjectsV2` (`list-type=2`) paginated via
   * `NextContinuationToken` — real S3 returns at most 1000 keys per page. The response is
   * parsed by `parseListing` (real S3/R2 XML or the dev imitation's JSON — sniffed by body).
   */
  async list(prefix: string): Promise<IListedObject[]> {
    this.require('list');
    const stub = this.capability();
    if (stub) return stub.list(prefix);
    const { endpoint, bucket, prefix: folder = '' } = this.s3();
    const out: IListedObject[] = [];
    let token: string | null = null;
    do {
      const query = `list-type=2&prefix=${encodeURIComponent(`${folder}${prefix}`)}`
        + (token ? `&continuation-token=${encodeURIComponent(token)}` : '');
      const res = await this.send('GET', `${endpoint}${bucket}/?${query}`);
      if (!res.ok) throw new Error(`provider "${this.provider.name}": list ${prefix} failed (${res.status})`);
      const page = parseListing(await res.text());
      // the connector's folder is the handle's business: listings come back store-relative
      out.push(...(folder ? page.contents.map((o) => ({ ...o, key: o.key.slice(folder.length) })) : page.contents));
      token = page.next;
    } while (token !== null);
    return out;
  }

  /**
   * Text or bytes. The content type and the cache policy are stored WITH the object (S3 object
   * metadata) and served back with it — that is how a CDN in front of the store learns how long
   * an artifact may live. A condition (`If-Match` / `If-None-Match`) makes the write a 412 when
   * someone else got there first. All of them travel unsigned: S3 signs the payload hash, not the
   * headers — R2 honours the conditions that way (checked live).
   */
  put(key: string, body: string | Uint8Array, meta: IPutMeta = {}): Promise<Response> {
    this.require('put');
    const stub = this.capability();
    if (stub) return stub.put(key, body, meta);
    const headers: Record<string, string> = {};
    if (meta.contentType) headers['content-type'] = meta.contentType;
    if (meta.cacheControl) headers['cache-control'] = meta.cacheControl;
    if (meta.ifMatch) headers['if-match'] = meta.ifMatch;
    if (meta.ifNoneMatch) headers['if-none-match'] = meta.ifNoneMatch;
    return this.send('PUT', this.urlFor(key), body, headers);
  }

  delete(key: string): Promise<Response> {
    this.require('delete');
    const stub = this.capability();
    if (stub) return stub.delete(key);
    return this.send('DELETE', this.urlFor(key));
  }

  /**
   * The object's address on this connector — for caches and links. Actual fetching should go
   * through the handle's operations: on a credentialed connector they sign the request, while
   * the address stays just an address.
   */
  urlFor(key: string): string {
    const { connector } = this.provider;
    if (connector.transport === 'web') return `${connector.url}${key}`;
    // no address behind a capability — a stable name still serves as a cache key
    if (connector.transport === 'capability') return `capability:${connector.binding}/${key}`;
    return `${connector.endpoint}${connector.bucket}/${encodeKey(`${connector.prefix ?? ''}${key}`)}`;
  }

  /**
   * A presigned address for ONE upload to `key`: the holder may PUT for `expiresSeconds`, with
   * exactly the headers given (the content type, the size) — and nothing else. Only a credentialed
   * s3 connector with the `put` op can sign one; the credentials never leave the handle.
   */
  presignPut(key: string, headers: Readonly<Record<string, string>>, expiresSeconds: number): Promise<string> {
    this.require('put');
    const credentials = this.credentials();
    if (!credentials) throw new ProviderOpError(this.provider, 'put');
    return presignUrl({ method: 'PUT', url: this.urlFor(key), credentials, headers, expiresSeconds });
  }

  private async send(
    method: string,
    url: string,
    body?: string | Uint8Array,
    extraHeaders: Record<string, string> = {},
  ): Promise<Response> {
    const credentials = this.credentials();
    const signed = credentials ? await signRequest({ method, url, credentials, body }) : {};
    // bytes travel as a detached ArrayBuffer — a Uint8Array view is not a BodyInit under strict lib typings
    const payload = body instanceof Uint8Array ? body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer : body;
    return this.fetchImpl(url, { method, body: payload, headers: { ...extraHeaders, ...signed } });
  }

  /** the granted stub, for a capability connector; a capability parsed without its stub is an error */
  private capability(): IStoreCapability | null {
    const { connector } = this.provider;
    if (connector.transport !== 'capability') return null;
    const stub = stubOf(connector) as IStoreCapability | undefined;
    if (!stub) throw new Error(`provider "${this.provider.name}": capability "${connector.binding}" was not granted`);
    return stub;
  }

  private credentials(): IS3Credentials | null {
    const { connector } = this.provider;
    return connector.transport === 's3' ? connector.credentials ?? null : null;
  }

  private s3() {
    const { connector } = this.provider;
    if (connector.transport !== 's3') throw new ProviderOpError(this.provider, 'list');
    return connector;
  }

  private require(op: ProviderOp): void {
    if (!this.ops.has(op)) throw new ProviderOpError(this.provider, op);
  }
}
