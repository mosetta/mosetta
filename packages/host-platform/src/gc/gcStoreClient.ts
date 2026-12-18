import { HostPlatformUnavailableError } from '../errors';
import { ConnectorHandle, signRequest } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import type { IGcBindingInventory, IGcObjectInfo } from './gcTypes';

const CONTENTS_RE = /<Contents>([\s\S]*?)<\/Contents>/g;
const KEY_RE = /<Key>([\s\S]*?)<\/Key>/;
const SIZE_RE = /<Size>(\d+)<\/Size>/;
const ETAG_RE = /<ETag>([\s\S]*?)<\/ETag>/;
const LAST_MODIFIED_RE = /<LastModified>([\s\S]*?)<\/LastModified>/;
const TRUNCATED_RE = /<IsTruncated>(true|false)<\/IsTruncated>/i;
const NEXT_TOKEN_RE = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/;

function unescapeXml(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', '\'')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

interface IParsedS3Page {
  readonly objects: readonly IGcObjectInfo[];
  readonly nextToken: string | null;
}

interface IJsonListedItem {
  readonly key: string;
  readonly size?: number;
  readonly etag?: string;
  readonly lastModified?: string;
  readonly lastModifiedMs?: number;
}

function parseJsonListedItem(item: IJsonListedItem): IGcObjectInfo {
  const lm = typeof item.lastModifiedMs === 'number'
    ? item.lastModifiedMs
    : item.lastModified ? Date.parse(item.lastModified) : NaN;
  return {
    key: item.key,
    size: Number(item.size ?? 0),
    etag: item.etag,
    ...(Number.isFinite(lm) ? { lastModifiedMs: lm } : {}),
  };
}

function parseJsonListing(trimmed: string): IParsedS3Page {
  const parsed = JSON.parse(trimmed) as { readonly contents?: readonly IJsonListedItem[]; readonly next?: string | null } | readonly IJsonListedItem[];
  if (!Array.isArray(parsed) && !Array.isArray((parsed as { contents?: unknown }).contents)) {
    throw new HostPlatformUnavailableError('GC refused a listing without contents');
  }
  const items: readonly IJsonListedItem[] = Array.isArray(parsed)
    ? parsed
    : ((parsed as { readonly contents?: readonly IJsonListedItem[] }).contents ?? []);
  const nextToken = Array.isArray(parsed) ? null : ((parsed as { next?: string | null }).next ?? null);
  return { objects: items.map(parseJsonListedItem), nextToken };
}

function parseXmlListing(body: string): IParsedS3Page {
  const objects: IGcObjectInfo[] = [];
  CONTENTS_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CONTENTS_RE.exec(body)) !== null) {
    const block = match[1];
    const keyM = KEY_RE.exec(block);
    if (!keyM) throw new HostPlatformUnavailableError('GC refused a listing without an object key');
    const sizeM = SIZE_RE.exec(block);
    const etagM = ETAG_RE.exec(block);
    const lmM = LAST_MODIFIED_RE.exec(block);
    const lmMs = lmM ? Date.parse(unescapeXml(lmM[1])) : NaN;
    objects.push({
      key: unescapeXml(keyM[1]),
      size: sizeM ? Number(sizeM[1]) : 0,
      ...(etagM ? { etag: unescapeXml(etagM[1]) } : {}),
      ...(Number.isFinite(lmMs) ? { lastModifiedMs: lmMs } : {}),
    });
  }
  const truncated = TRUNCATED_RE.exec(body)?.[1]?.toLowerCase() === 'true';
  const nextM = NEXT_TOKEN_RE.exec(body);
  if (truncated && !nextM?.[1]) throw new HostPlatformUnavailableError('GC refused a truncated listing without a cursor');
  return { objects, nextToken: truncated && nextM ? unescapeXml(nextM[1]) : null };
}

/** Parses S3 ListObjectsV2 XML (preserving `<LastModified>`) or dev JSON listings. */
export function parseGcListing(body: string): IParsedS3Page {
  const trimmed = body.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return parseJsonListing(trimmed);
  if (!trimmed.includes('<ListBucketResult') || !(trimmed.endsWith('</ListBucketResult>') || trimmed.endsWith('/>'))) {
    throw new HostPlatformUnavailableError('GC refused an invalid bucket listing');
  }
  return parseXmlListing(body);
}

/** Portable store facade used by the GC runner across R2 (via objectStoreFetch) and S3/Garage. */
export class GcStoreClient {
  private readonly handle: ConnectorHandle;

  private readonly fetchImpl: typeof fetch;

  constructor(
    readonly connector: IStoreConnector,
    fetchImpl: typeof fetch,
    private readonly inventory?: IGcBindingInventory,
  ) {
    this.handle = new ConnectorHandle(connector, fetchImpl);
    this.fetchImpl = fetchImpl.bind(globalThis);
  }

  private async listLocal(prefix: string): Promise<readonly IGcObjectInfo[]> {
    const items = await this.handle.list(prefix);
    return items.map((o) => ({ key: o.key, size: o.size, etag: o.etag }));
  }

  firstPage(): Promise<readonly IGcObjectInfo[]> {
    return this.readListing('', true);
  }

  list(prefix = ''): Promise<readonly IGcObjectInfo[]> {
    return this.readListing(prefix, false);
  }

  private async readListing(prefix: string, single: boolean): Promise<readonly IGcObjectInfo[]> {
    const conn = this.connector.connector;
    if (conn.transport !== 's3') return this.listLocal(prefix);
    const endpoint = conn.endpoint.endsWith('/') ? conn.endpoint : `${conn.endpoint}/`;
    const folder = conn.prefix ?? '';
    const out: IGcObjectInfo[] = [];
    let token: string | null = null;
    do {
      const query = `list-type=2&prefix=${encodeURIComponent(`${folder}${prefix}`)}`
        + (token ? `&continuation-token=${encodeURIComponent(token)}` : '');
      const url = `${endpoint}${conn.bucket}/?${query}`;
      const headers = conn.credentials
        ? await signRequest({ method: 'GET', url, credentials: conn.credentials })
        : {};
      const res = await this.fetchImpl(url, { method: 'GET', headers });
      if (!res.ok) {
        await res.text().catch(() => '');
        throw new HostPlatformUnavailableError(`GC listing failed for ${this.connector.store} (${res.status})`);
      }
      const page = parseGcListing(await res.text());
      for (const obj of page.objects) {
        if (!obj.key.startsWith(folder + prefix)) throw new HostPlatformUnavailableError('GC refused a listing outside the requested prefix');
        const key = obj.key.slice(folder.length);
        out.push({ ...obj, key });
      }
      if (single) return this.checkedPage(page, out);
      token = page.nextToken;
    } while (token !== null);
    return prefix ? out : this.inventory?.merge(this.connector, out) ?? out;
  }

  private checkedPage(page: IParsedS3Page, objects: IGcObjectInfo[]): IGcObjectInfo[] {
    if (page.nextToken && !objects.length) throw new HostPlatformUnavailableError('Empty truncated GC page');
    return objects;
  }

  async readJson<T>(key: string): Promise<{ readonly value: T; readonly etag: string | null } | null> {
    const res = await this.handle.get(key);
    if (!res.ok) {
      await res.text().catch(() => '');
      if (res.status === 404) return null;
      throw new HostPlatformUnavailableError(`GC read failed for ${key} (${res.status})`);
    }
    const etag = res.headers.get('etag');
    const value = await res.json().catch(() => null) as T | null;
    return value === null ? null : { value, etag };
  }

  async rememberPublication(release: string): Promise<void> {
    const key = `releases/retired/${release}/manifest.json`;
    const res = await this.handle.put(key, '{}', { contentType: 'application/json', ifNoneMatch: '*' });
    await res.body?.cancel();
    if (!res.ok && res.status !== 412) throw new HostPlatformUnavailableError(`GC failed to preserve ${release}`);
  }

  async readIndex<T>(key: string, parse: (raw: unknown) => T | null): Promise<T | null> {
    const res = await this.handle.get(key);
    if (!res.ok) {
      await res.body?.cancel();
      if (res.status === 404) return null;
      throw new HostPlatformUnavailableError(`GC cannot read ${key} (${res.status})`);
    }
    const value = parse(await res.json());
    if (!value) throw new HostPlatformUnavailableError(`GC refused an invalid ${key}`);
    return value;
  }

  async putJsonIfMatch(key: string, value: unknown, etag: string): Promise<boolean> {
    const res = await this.handle.put(key, JSON.stringify(value), {
      contentType: 'application/json; charset=utf-8',
      cacheControl: 'no-cache',
      ifMatch: etag,
    });
    await res.text().catch(() => '');
    return res.ok;
  }

  async delete(key: string): Promise<boolean> {
    if (this.inventory?.deferDelete(this.connector, key)) return true;
    const res = await this.handle.delete(key);
    await res.text().catch(() => '');
    if (!res.ok && res.status !== 404) throw new HostPlatformUnavailableError(`GC delete failed for ${key} (${res.status})`);
    return true;
  }
}
