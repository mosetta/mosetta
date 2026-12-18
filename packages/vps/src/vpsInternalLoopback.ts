import { isValidPackageName, parseTileId } from '@mosetta/core/naming';
import { EMPTY_SHA256_HEX, S3Client, S3SigV4Signer } from '@mosetta/s3-media';
import { encodeKey, safeStoreKey } from '@mosetta/stores';
import type { IS3Credentials } from '@mosetta/stores';
import { legacyGaragePublicReader } from './garagePublicReader.mjs';
import { isCodePointer } from './mutableObjectKeys.mjs';
import type { IDevIdp } from './devIdp';
import type { IVpsResolvedConfig } from './vpsEnvConfig';
import type { VpsMutableObjects } from './vpsMutableObjects';

export interface IVpsInternalLoopbackOptions {
  readonly config: IVpsResolvedConfig;
  readonly baseFetch: typeof fetch;
  readonly now: () => number;
  readonly devIdp: IDevIdp | null;
  readonly mutableObjects?: VpsMutableObjects;
}

// Historical code URLs encode a scoped package name as one path component.
function isScopedPackageSegment(segment: string): boolean {
  if (!segment.startsWith('@') || segment.indexOf('/') !== segment.lastIndexOf('/')) return false;
  return isValidPackageName(segment) || Boolean(parseTileId(`${segment}/__palette__/distribution`));
}

/** null means another origin/prefix, false means this public origin contained an invalid key. */
function matchPublicOriginKey(url: URL, originBase: string, scopedPackages = false): string | null | false {
  if (!originBase) return null;
  let parsed: URL;
  try {
    parsed = new URL(originBase);
  } catch {
    // fallback: invalid origin base cannot match any request URL
    return null;
  }
  if (url.origin !== parsed.origin) return null;
  const basePath = parsed.pathname.replace(/\/+$/, '');
  if (!url.pathname.startsWith(`${basePath}/`)) return null;
  try {
    const segments = url.pathname.slice(basePath.length + 1).split('/').map(decodeURIComponent);
    if (segments.some((segment) => segment.includes('/') && !(scopedPackages && isScopedPackageSegment(segment)))) return false;
    return safeStoreKey(segments.join('/'));
  } catch {
    // safe: reject malformed keys before any physical request.
    return false;
  }
}

function copyConditionalHeaders(source: Headers, target: Headers): void {
  for (const name of ['if-none-match', 'if-match', 'range']) {
    const value = source.get(name);
    if (value) target.set(name, value);
  }
}

/**
 * Zero-TLS in-process fetch router for VPS containers:
 * rewrites virtual `https://` S3 sidecar URLs to `http://`, signs internal code/CDN
 * bucket reads directly against S3/Garage, and dispatches `idp.*` and internal platform
 * hosts in-process without self-signed TLS hops.
 */
export class VpsInternalLoopback {
  private readonly cfg: IVpsResolvedConfig;

  private readonly baseFetch: typeof fetch;

  private readonly now: () => number;

  private readonly devIdp: IDevIdp | null;

  private readonly publicReader: Promise<{ client: S3Client; credentials: IS3Credentials } | null>;

  private readonly externalOidcHost: string;

  private readonly mutableObjects?: VpsMutableObjects;

  private dispatchInternal: (request: Request) => Promise<Response> = () => Promise.resolve(
    new Response('Service unavailable', { status: 503 }),
  );

  constructor(options: IVpsInternalLoopbackOptions) {
    this.cfg = options.config;
    this.baseFetch = options.baseFetch;
    this.now = options.now;
    this.devIdp = options.devIdp;
    this.mutableObjects = options.mutableObjects;
    let oidcHost = '';
    const oidcIssuer = this.cfg.env.OIDC_ISSUER?.trim();
    if (oidcIssuer) {
      try {
        oidcHost = new URL(oidcIssuer).hostname.toLowerCase();
      } catch {
        // safe: ignore invalid OIDC_ISSUER when computing external host exclusion
      }
    }
    this.externalOidcHost = oidcHost;
    this.publicReader = this.createPublicReader();
  }

  private async createPublicReader(): Promise<{ client: S3Client; credentials: IS3Credentials } | null> {
    if (!this.cfg.s3InternalEndpoint) return null;
    let credentials = this.cfg.s3PublicReadCredentials;
    const secret = this.cfg.env.PLATFORM_INTERNAL_SECRET?.trim();
    const managedGarage = this.cfg.s3InternalEndpoint === 'http://garage:3900' || this.cfg.env.S3_PUBLIC_READ_GARAGE_DERIVE === '1';
    if (!credentials && managedGarage && secret && secret.length >= 32) {
      credentials = await legacyGaragePublicReader(secret);
    }
    if (!credentials || credentials.accessKeyId === this.cfg.s3Credentials?.accessKeyId) return null;
    return {
      credentials,
      client: new S3Client({
        internalEndpoint: `${this.cfg.s3InternalEndpoint}/`,
        credentials,
        region: this.cfg.s3Region,
        fetch: this.baseFetch,
        now: this.now,
      }),
    };
  }

  /** Binds the unified main request handler once all host services are constructed. */
  setDispatch(dispatch: (request: Request) => Promise<Response>): void {
    this.dispatchInternal = dispatch;
  }

  /** Physical purge addresses the stored bytes even when SQL shadows a legacy S3 object. */
  readonly rawStoreFetch: typeof fetch = (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    return url.origin === this.cfg.s3InternalVirtualOrigin
      ? this.forwardVirtualS3(request, url)
      : this.baseFetch(request);
  };

  /** Returns the `typeof fetch` implementation used for host-side internal calls. */
  readonly fetch: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? (init ? new Request(input, init) : input) : new Request(input, init);
    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      // fallback: non-URL fetch inputs delegate directly to base fetch
      return this.baseFetch(input, init);
    }

    const managed = await this.mutableObjects?.tryFetch(req);
    if (managed) return managed;
    if (this.cfg.s3InternalVirtualOrigin && url.origin === this.cfg.s3InternalVirtualOrigin) {
      return this.forwardVirtualS3(req, url);
    }

    const method = req.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD') {
      const bucketRes = await this.tryFetchPublicBucket(url, req);
      if (bucketRes) return bucketRes;
    }

    const host = url.hostname.toLowerCase();
    if (this.isDevIdpRequest(url, host)) {
      return this.devIdp!.fetch(req);
    }
    if (this.isInternalPlatformHost(host)) {
      return this.dispatchInternal(req);
    }
    return this.baseFetch(input, init);
  };

  /** Serves `GET`/`HEAD` requests from user isolates matching configured public code/CDN origins. */
  readonly publicReadFetch = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const res = await this.tryFetchPublicBucket(url, req);
    return res ?? new Response('Forbidden', { status: 403, headers: { 'cache-control': 'no-store' } });
  };

  /** Entry for the public CDN proxy. The authority cannot select a bucket or invoke a write. */
  readonly publicCodeIndex = (req: Request): Promise<Response> | null => {
    const key = matchPublicOriginKey(new URL(req.url), this.cfg.codeOrigin, true);
    if (!key || !isCodePointer(key) || !['GET', 'HEAD'].includes(req.method)) return null;
    return this.fetchPublicCodeIndex(key, req);
  };

  private async fetchPublicCodeIndex(key: string, req: Request): Promise<Response> {
    const managed = this.mutableObjects?.publicIndex(key, req, async () => {
      const read = new Request(req.url);
      return (await this.fetchInternalBucketObject(this.cfg.codeBucket, key, read))
        ?? new Response(null, { status: 503 });
    });
    if (managed) return managed;
    return (await this.fetchInternalBucketObject(this.cfg.codeBucket, key, req)) ?? new Response(null, { status: 503 });
  }

  private isDevIdpRequest(url: URL, host: string): boolean {
    if (!this.devIdp) return false;
    return url.origin === this.devIdp.issuer
      || url.href === this.devIdp.issuer
      || url.href.startsWith(`${this.devIdp.issuer}/`)
      || Boolean(this.cfg.idpHost && host === this.cfg.idpHost);
  }

  private isInternalPlatformHost(host: string): boolean {
    if (this.cfg.idpHost && host === this.cfg.idpHost) return false;
    if (this.externalOidcHost && host === this.externalOidcHost) return false;
    return Boolean(
      (this.cfg.authHost && host === this.cfg.authHost)
      || (this.cfg.apiHost && host === this.cfg.apiHost)
      || (this.cfg.cabinetHost && host === this.cfg.cabinetHost)
      || (this.cfg.platformDomain && host === this.cfg.platformDomain)
      || (this.cfg.projectsDomain && (host === this.cfg.projectsDomain || host.endsWith(`.${this.cfg.projectsDomain}`))),
    );
  }

  private forwardVirtualS3(req: Request, url: URL): Promise<Response> {
    const target = new URL(url.href);
    target.protocol = 'http:';
    const headers = new Headers(req.headers);
    if (this.cfg.env.VPS_SUPERVISOR_TOKEN) {
      target.host = new URL(this.cfg.s3InternalEndpoint).host;
      headers.set('x-mosetta-fs-origin', 'provider');
    }
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && req.body !== null;
    const init: RequestInit & { duplex?: 'half' } = {
      method: req.method,
      headers,
      ...(hasBody ? { body: req.body, duplex: 'half' as const } : {}),
    };
    return this.baseFetch(new Request(target.href, init));
  }

  private async tryFetchPublicBucket(url: URL, req: Request): Promise<Response | null> {
    const codeKey = matchPublicOriginKey(url, this.cfg.codeOrigin, true);
    if (codeKey === false) return new Response('Invalid public object key', { status: 400 });
    if (codeKey) {
      if (isCodePointer(codeKey)) return this.fetchPublicCodeIndex(codeKey, req);
      const res = await this.fetchInternalBucketObject(this.cfg.codeBucket, codeKey, req);
      if (res) return res;
    }
    const cdnKey = matchPublicOriginKey(url, this.cfg.cdnOrigin);
    if (cdnKey === false) return new Response('Invalid public object key', { status: 400 });
    if (cdnKey) {
      const res = await this.fetchInternalBucketObject(this.cfg.cdnBucket, cdnKey, req);
      if (res) return res;
    }
    return null;
  }

  private async fetchInternalBucketObject(bucket: string, key: string, req: Request): Promise<Response | null> {
    const method = req.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return null;

    const reader = await this.publicReader;
    if (reader) {
      const s3Url = reader.client.objectUrl(bucket, key, 'internal');
      const signed = await S3SigV4Signer.signRequest({
        method,
        url: s3Url,
        credentials: reader.credentials,
        region: this.cfg.s3Region,
        payloadHash: EMPTY_SHA256_HEX,
        now: new Date(this.now()),
      });
      const headers = new Headers({ ...signed });
      copyConditionalHeaders(req.headers, headers);
      return this.baseFetch(s3Url, { method, headers, redirect: 'manual' });
    }

    if (this.cfg.garageWebEndpoint) {
      const headers = new Headers();
      headers.set('host', `${bucket}.${this.cfg.garageWebDomain}`);
      copyConditionalHeaders(req.headers, headers);
      return this.baseFetch(`${this.cfg.garageWebEndpoint}/${encodeKey(key)}`, { method, headers, redirect: 'manual' });
    }
    return new Response('Public object storage unavailable', { status: 503, headers: { 'cache-control': 'no-store' } });
  }
}
