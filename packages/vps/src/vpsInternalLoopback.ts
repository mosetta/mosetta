import { EMPTY_SHA256_HEX, S3Client, S3SigV4Signer } from '@mosetta/s3-media';
import type { IDevIdp } from './devIdp';
import type { IVpsResolvedConfig } from './vpsEnvConfig';

export interface IVpsInternalLoopbackOptions {
  readonly config: IVpsResolvedConfig;
  readonly baseFetch: typeof fetch;
  readonly now: () => number;
  readonly devIdp: IDevIdp | null;
}

function matchPublicOriginKey(url: URL, originBase: string): string | null {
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
  const rel = basePath
    ? (url.pathname.startsWith(`${basePath}/`) ? url.pathname.slice(basePath.length + 1) : '')
    : url.pathname.replace(/^\/+/, '');
  if (!rel) return null;
  return rel.split('/').map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      // fallback: keep raw path segment when percent-decoding fails
      return segment;
    }
  }).join('/');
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

  private readonly internalS3Client: S3Client | null;

  private readonly externalOidcHost: string;

  private dispatchInternal: (request: Request) => Promise<Response> = () => Promise.resolve(
    new Response('Service unavailable', { status: 503 }),
  );

  constructor(options: IVpsInternalLoopbackOptions) {
    this.cfg = options.config;
    this.baseFetch = options.baseFetch;
    this.now = options.now;
    this.devIdp = options.devIdp;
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
    this.internalS3Client = this.cfg.s3InternalEndpoint && this.cfg.s3Credentials
      ? new S3Client({
        internalEndpoint: `${this.cfg.s3InternalEndpoint}/`,
        credentials: this.cfg.s3Credentials,
        region: this.cfg.s3Region,
        fetch: this.baseFetch,
        now: this.now,
      })
      : null;
  }

  /** Binds the unified main request handler once all host services are constructed. */
  setDispatch(dispatch: (request: Request) => Promise<Response>): void {
    this.dispatchInternal = dispatch;
  }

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
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && req.body !== null;
    const init: RequestInit & { duplex?: 'half' } = {
      method: req.method,
      headers: req.headers,
      ...(hasBody ? { body: req.body, duplex: 'half' as const } : {}),
    };
    return this.baseFetch(new Request(target.href, init));
  }

  private async tryFetchPublicBucket(url: URL, req: Request): Promise<Response | null> {
    const codeKey = matchPublicOriginKey(url, this.cfg.codeOrigin);
    if (codeKey) {
      const res = await this.fetchInternalBucketObject(this.cfg.codeBucket, codeKey, req);
      if (res) return res;
    }
    const cdnKey = matchPublicOriginKey(url, this.cfg.cdnOrigin);
    if (cdnKey) {
      const res = await this.fetchInternalBucketObject(this.cfg.cdnBucket, cdnKey, req);
      if (res) return res;
    }
    return null;
  }

  private async fetchInternalBucketObject(bucket: string, key: string, req: Request): Promise<Response | null> {
    const method = req.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return null;

    if (this.internalS3Client && this.cfg.s3Credentials) {
      const s3Url = this.internalS3Client.objectUrl(bucket, key, 'internal');
      const signed = await S3SigV4Signer.signRequest({
        method,
        url: s3Url,
        credentials: this.cfg.s3Credentials,
        region: this.cfg.s3Region,
        payloadHash: EMPTY_SHA256_HEX,
        now: new Date(this.now()),
      });
      const headers = new Headers({ ...signed });
      copyConditionalHeaders(req.headers, headers);
      return this.baseFetch(s3Url, { method, headers });
    }

    if (this.cfg.garageWebEndpoint) {
      const headers = new Headers();
      headers.set('host', `${bucket}.${this.cfg.garageWebDomain}`);
      copyConditionalHeaders(req.headers, headers);
      return this.baseFetch(`${this.cfg.garageWebEndpoint}/${key}`, { method, headers });
    }
    return null;
  }
}
