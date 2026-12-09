// Content transport (generalizes the earlier write-only content store).
// NOT an ambient framework capability — the framework/glue registers nothing writable. A TRUSTED module
// (the editor) opts IN by adding a transport implementation to its `services`; an ordinary module has no
// transport (injecting the token throws → no write access blessed by default). Prod: an S3 transport
// gated by a store-access secret from a secret store (deferred — just the seam).
import { DiInject, DiService, SingleDiToken } from '@mosetta/di';
import { PROVIDER_ORIGIN_TOKEN, PROVIDERS_TOKEN } from '@mosetta/server-action/server';
import { StoreConnectors, parseStoreConnectors } from '@mosetta/stores';
import type { IStoreConnector, ConnectorHandle, TStoreOp } from '@mosetta/stores';
import { metaPath } from './paths';
import type { TContentKind } from './model';
import { ContentBaseError } from './errors';
import { requireResourceTarget, RESOURCE_TARGET_HEADER } from './managed';
import type { IManagedContentRead, IManagedContentObject } from './managed';

export interface IContentTransport {
  /** read a JSON document; null when it does not exist */
  read(path: string): Promise<unknown>;
  write(path: string, json: unknown): Promise<void>;
  /**
   * list names under a trailing-slash prefix: entity names for a kind prefix (`pages/`),
   * draft ids for a drafts prefix (`pages/<name>/drafts/`)
   */
  list(prefix: string): Promise<string[]>;
  /** delete a draft file or a whole entity folder */
  delete(path: string): Promise<void>;
  /** RAW object keys under a prefix (no domain reconstruction) — for the publish-marker folder */
  keys(prefix: string): Promise<string[]>;
}

export const CONTENT_TRANSPORT_TOKEN = new SingleDiToken<IContentTransport>('@mosetta/content/transport');

// Thrown on non-ok transport responses; `status` lets the repository map the provider's state-machine
// enforcement (409 = immutable revision) to a domain error.
export class ContentTransportError extends ContentBaseError {
  override readonly status: number;

  constructor(
    status: number,
    message: string,
  ) {
    super({
      appErrorType: 'CONTENT_TRANSPORT_ERROR',
      message,
      status,
      exposure: 'internal',
    });
    this.status = status;
  }
}

// DEV transport over the PROVIDER MODEL: providers arrive from the isolate ENV AS IS (including
// the write entry — until a system of selective secret provisioning per module exists); without
// them (old compositions) — fall back to the self-description descriptor. Selection is by the
// REQUIRED operation; in prod only the connector changes.
@DiService(CONTENT_TRANSPORT_TOKEN)
export class DevContentTransport implements IContentTransport {
  private readonly origin: string;

  private readonly envProviders: readonly IStoreConnector[];

  private readonly fetchImpl: typeof fetch;

  private manager: Promise<StoreConnectors> | null = null;

  constructor(
    @DiInject(PROVIDER_ORIGIN_TOKEN)
    providerOrigin: string,
    @DiInject(PROVIDERS_TOKEN)
    providers: readonly IStoreConnector[],
  ) {
    this.origin = providerOrigin.replace(/\/$/, '');
    this.envProviders = providers;
    // bind to globalThis — the global fetch must NOT be called as a method of `this` (workerd is strict).
    this.fetchImpl = fetch.bind(globalThis);
  }

  async read(path: string): Promise<unknown> {
    const res = await (await this.handle('get')).get(path);
    if (res.status === 404) return null;
    if (!res.ok) throw new ContentTransportError(res.status, `content read ${path} failed: ${res.status} ${await res.text()}`);
    return res.json();
  }

  async readManaged(path: string): Promise<IManagedContentRead | null> {
    const response = await (await this.handle('get')).get(path);
    if (response.status === 404) {
      await response.body?.cancel(); return null;
    }
    if (!response.ok) {
      await response.body?.cancel(); throw new ContentTransportError(response.status, 'Managed content read refused');
    }
    const document: unknown = await response.json();
    let target: unknown;
    try {
      target = JSON.parse(response.headers.get(RESOURCE_TARGET_HEADER) ?? 'null') as unknown;
    } catch {
      throw new ContentTransportError(503, 'Invalid managed resource target');
    }
    return { document, target: requireResourceTarget(target) };
  }

  async listManaged(prefix: string): Promise<readonly IManagedContentObject[]> {
    const objects = await (await this.handle('list')).list(prefix);
    return objects.map((one) => ({ ...one, target: requireResourceTarget((one as IManagedContentObject).target) }));
  }

  async write(path: string, json: unknown): Promise<void> {
    const res = await (await this.handle('put')).put(path, JSON.stringify(json));
    if (!res.ok) throw new ContentTransportError(res.status, `content write ${path} failed: ${res.status} ${await res.text()}`);
    await res.arrayBuffer(); // body is unused, but the stream must be closed
  }

  // Names from an S3-style KEY listing (an honest `list`); the domain shape is reconstructed
  // here: an ENTITY is a folder containing the meta file, a DRAFT is a json file under `drafts/`.
  async list(prefix: string): Promise<string[]> {
    const objects = await (await this.handle('list')).list(prefix);
    if (prefix.endsWith('/drafts/')) {
      return objects
        .map((o) => o.key.slice(prefix.length))
        .filter((rest) => /^[^/]+\.json$/.test(rest))
        .map((rest) => rest.slice(0, -'.json'.length))
        .sort();
    }
    const kind = prefix.replace(/\/$/, '') as TContentKind;
    const keys = new Set(objects.map((o) => o.key));
    const names = new Set<string>();
    for (const o of objects) {
      const seg = o.key.slice(prefix.length).split('/')[0];
      if (seg && keys.has(metaPath(kind, seg))) names.add(seg);
    }
    return [...names].sort();
  }

  async keys(prefix: string): Promise<string[]> {
    return (await (await this.handle('list')).list(prefix)).map((o) => o.key).sort();
  }

  /**
   * A draft file by its path, or a whole ENTITY FOLDER. Two kinds of store answer the folder:
   * dev's disk removes the directory with everything in it (and refuses its files one by one —
   * metas and versions are immutable there), while an S3 store has no folders — only keys under
   * a prefix — and answers a missing key with 204, deleting nothing (the page stayed in the
   * production store with every file it had). So: the folder path first, then whatever is still
   * listed under it, object by object — nothing on a disk, every file on S3.
   */
  async delete(path: string): Promise<void> {
    await this.deleteKey(path);
    if (path.endsWith('.json')) return;
    const left = await (await this.handle('list')).list(`${path}/`);
    for (const object of left) await this.deleteKey(object.key);
  }

  private async deleteKey(key: string): Promise<void> {
    const res = await (await this.handle('delete')).delete(key);
    if (res.status === 404) return; // already gone — deletion is idempotent
    if (!res.ok) throw new ContentTransportError(res.status, `content delete ${key} failed: ${res.status} ${await res.text()}`);
    await res.arrayBuffer();
  }

  private async handle(op: TStoreOp): Promise<ConnectorHandle> {
    this.manager ??= this.envProviders.length
      ? Promise.resolve(new StoreConnectors(this.envProviders, this.fetchImpl))
      : (async () => {
        // fallback for compositions without an env projection: the self-description descriptor
        // (it carries no credentials — against a locked-down dev such a transport can only do
        // what is open)
        const res = await this.fetchImpl(`${this.origin}/__mosetta__/providers`);
        if (!res.ok) throw new ContentTransportError(res.status, `provider descriptor failed: ${res.status} ${await res.text()}`);
        return new StoreConnectors(parseStoreConnectors(await res.json()), this.fetchImpl);
      })();
    const handle = (await this.manager).pick('content', op);
    if (!handle) throw new ContentTransportError(501, `no content provider capable of "${op}"`);
    return handle;
  }
}
