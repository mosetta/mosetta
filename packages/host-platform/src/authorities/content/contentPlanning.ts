import { ContentError, ContentTransportError } from '@mosetta/content';
import type { ContentKind, IContentTransport } from '@mosetta/content';
import { metaPath } from '@mosetta/content/paths';
import { parseContentPath } from '@mosetta/content/policy';
import type { IStoreCapability, IPutMeta } from '@mosetta/stores';
import { ProjectCataloguePolicy } from '@mosetta/identity';
import { ContentReadLimit } from './contentIo';

export interface IContentWrite {
  readonly method: 'put' | 'delete'; readonly key: string; readonly body: string | null;
  readonly bodyDigest: string | null; readonly requestDigest: string; readonly condition: IPutMeta;
}
export interface IContentWritePlan { readonly v: 1; readonly commandDigest: string; readonly writes: readonly IContentWrite[]; readonly result: Readonly<Record<string, unknown>> }
export async function contentRequestDigest(method: string, key: string, bodyDigest: string | null, condition: IPutMeta = {}): Promise<string> {
  return ProjectCataloguePolicy.hash(JSON.stringify({ method, key, bodyDigest, condition }));
}

/** Per invocation only. Domain writes are buffered; every protected read is a claimed, serial I/O. */
export class ContentPlanningTransport implements IContentTransport {
  readonly #cache = new Map<string, { readonly body: string | null; readonly etag: string | null }>();

  readonly #listCache = new Map<string, readonly string[]>();

  readonly #changes = new Map<string, { readonly method: 'put' | 'delete'; readonly body: string | null }>();

  #tail: Promise<unknown> = Promise.resolve();

  #failed = false;

  readonly #absent = new Set<string>();

  constructor(private readonly openStore: () => IStoreCapability, private readonly writable: (key: string, method: 'put' | 'delete') => boolean,
    private readonly readCatalogue: <T>(read: () => Promise<T>) => Promise<T>) {}

  get failed(): boolean {
    return this.#failed;
  }

  healthy(): void {
    if (this.#failed) throw new ContentTransportError(503, 'Content planning I/O is uncertain');
  }

  private knownAbsent(key: string): boolean {
    for (const [prefix, listed] of this.#listCache) {
      if (key.startsWith(prefix) && !listed.includes(key)) return true;
    }
    return false;
  }

  private io<T>(send: (store: IStoreCapability) => Promise<T>): Promise<T> {
    const run = async () => {
      this.healthy();
      try {
        return await send(this.openStore());
      } catch (error) {
        if (!(error instanceof ContentReadLimit)) this.#failed = true;
        throw error;
      }
    };
    const result = this.#tail.then(run);
    this.#tail = result.catch(() => undefined);
    return result;
  }

  async bytes(key: string): Promise<string | null> {
    if (this.#cache.has(key)) return this.#cache.get(key)!.body;
    if (this.knownAbsent(key)) {
      this.#cache.set(key, { body: null, etag: null });
      return null;
    }
    const held = await this.io(async (store) => {
      const response = await store.get(key);
      if (response.status === 404) {
        await response.body?.cancel(); return { body: null, etag: null };
      }
      if (!response.ok) {
        await response.body?.cancel(); throw new ContentTransportError(response.status, 'Content read failed');
      }
      const body = await response.text();
      const etag = response.headers.get('etag');
      if (!etag) throw new ContentTransportError(503, 'Content read lacks an authoritative ETag');
      return { body, etag };
    });
    this.#cache.set(key, held);
    return held.body;
  }

  async read(key: string): Promise<unknown> {
    const change = this.#changes.get(key);
    const body = change ? change.body : await this.bytes(key);
    if (body === null) return null;
    try {
      return JSON.parse(body) as unknown;
    } catch {
      throw new ContentError('CONFLICT', 'Malformed stored content');
    }
  }

  requireAbsent(prefix: string): void {
    this.#absent.add(prefix);
  }

  async write(key: string, value: unknown): Promise<void> {
    return this.writeBytes(key, JSON.stringify(value));
  }

  writeBytes(key: string, body: string): Promise<void> {
    if (!this.writable(key, 'put')) throw new ContentError('CONFLICT', 'Unexpected content write');
    if (body === undefined) throw new ContentError('CONFLICT', 'A content write requires JSON');
    this.#changes.delete(key); this.#changes.set(key, { method: 'put', body });
    return Promise.resolve();
  }

  async keys(prefix: string): Promise<string[]> {
    let base = this.#listCache.get(prefix);
    if (!base) {
      const listed = await this.io((store) => store.list(prefix));
      base = listed.filter((one) => one.key.startsWith(prefix)).map((one) => one.key);
      this.#listCache.set(prefix, base);
    }
    const keys = new Set(base);
    for (const [key, change] of this.#changes) if (key.startsWith(prefix)) {
      if (change.method === 'delete') keys.delete(key); else keys.add(key);
    }
    return [...keys].sort();
  }

  async list(prefix: string): Promise<string[]> {
    const keys = await this.keys(prefix);
    if (prefix.endsWith('/drafts/')) return keys.filter((key) => key.endsWith('.json') && !key.slice(prefix.length).includes('/')).map((key) => key.slice(prefix.length, -5));
    const kind = prefix.replace(/\/$/, '') as ContentKind;
    const names = new Set(keys.map((key) => key.slice(prefix.length).split('/')[0]));
    return [...names].filter((name) => keys.includes(metaPath(kind, name))).sort();
  }

  async delete(key: string): Promise<void> {
    const entity = parseContentPath(key);
    if (entity?.kind === 'entity') {
      for (const item of await this.keys(`${key}/`)) {
        const parsed = parseContentPath(item);
        if (!parsed || !['meta', 'draft', 'version'].includes(parsed.kind)) throw new ContentError('CONFLICT', 'Unknown content requires inventory');
        await this.delete(item);
      }
      return;
    }
    if (!this.writable(key, 'delete')) throw new ContentError('CONFLICT', 'Unexpected content deletion');
    this.#changes.delete(key); this.#changes.set(key, { method: 'delete', body: null });
  }

  async catalog<T>(read: () => Promise<T>): Promise<T> {
    return this.io(() => this.readCatalogue(read));
  }

  async plan(commandDigest: string, result: Readonly<Record<string, unknown>>): Promise<IContentWritePlan> {
    this.healthy();
    const writes: IContentWrite[] = [];
    for (const [key, change] of this.#changes) {
      let condition: IPutMeta = {};
      if (change.method === 'put') {
        await this.bytes(key);
        const etag = this.#cache.get(key)!.etag;
        if ([...this.#absent].some((prefix) => key.startsWith(prefix)) && etag !== null) throw new ContentError('ALREADY_EXISTS', 'A new content key already exists');
        condition = { contentType: 'application/json; charset=utf-8', ...(etag === null ? { ifNoneMatch: '*' } : { ifMatch: etag }) };
      }
      const bodyDigest = change.body === null ? null : await ProjectCataloguePolicy.hash(change.body);
      writes.push({ ...change, key, bodyDigest, condition, requestDigest: await contentRequestDigest(change.method, key, bodyDigest, condition) });
    }
    this.healthy();
    return { v: 1, commandDigest, writes, result };
  }
}
