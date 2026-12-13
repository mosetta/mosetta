// Transports and state types for the managed-local content state machine.
import { ContentError, ContentTransportError } from '@mosetta/content';
import type { TContentKind, IContentMutationTarget, IContentTransport } from '@mosetta/content';
import { GENERATION_PATH, metaPath, PUBLISHED_PREFIX } from '@mosetta/content/paths';
import { parseContentPath } from '@mosetta/content/policy';
import { ROOTS_PATH } from '@mosetta/content/roots';
import { contentObject, listContentKeys } from '@mosetta/server/devContent';
import type { IContentEnv } from '@mosetta/server/devContent';
import type { IContentPaletteOrigin } from '@mosetta/host-platform/dev-palettes';
import type { DevIconObjects } from './devIconObjects';
import { isIconStorageKey } from './devUtils';
import { DevContentFailure } from './errors';

export interface IResource extends Omit<IContentMutationTarget, 'accessVersion'> {
  accessVersion: number;
  scopeId?: string;
  readonly kind: TContentKind;
  name: string;
  state: 'live' | 'tombstone';
  paletteOrigin?: IContentPaletteOrigin;
  detachedPrefabOrigin?: IContentPaletteOrigin;
}

export interface IWrite {
  readonly key: string;
  readonly body: string | null;
}

export interface IOperation {
  readonly id: string;
  readonly action: string;
  readonly target: IContentMutationTarget;
  state: 'planning' | 'executing' | 'completed' | 'cancelled' | 'uncertain';
  plan?: readonly IWrite[];
  digest?: string;
  progress: number;
}

export interface IState {
  readonly v: 1;
  readonly root: string;
  initialized: boolean;
  resources: IResource[];
  operations: IOperation[];
  active: string | null;
}

export interface IDevContentPersistence {
  read(): IState | null;
  write(value: IState): void;
}

export interface IDevStorage {
  readonly env: IContentEnv & { readonly iconObjects?: Pick<DevIconObjects, 'fetch'> };
  readonly check: () => void;
}

/** This binding is private to the local manager, never a module STORE write fallback. */
export class DevDiskTransport implements IContentTransport {
  readonly #env: IContentEnv & { readonly iconObjects?: Pick<DevIconObjects, 'fetch'> };

  constructor(input: IDevStorage) {
    const wrap = (binding: IContentEnv['PAGES']): IContentEnv['PAGES'] => (binding
      ? {
        fetch: (request: string | Request, init?: RequestInit): Promise<Response> => {
          input.check();
          return binding.fetch(request, init);
        },
      }
      : undefined);
    this.#env = {
      PAGES: wrap(input.env.PAGES),
      PREFABS: wrap(input.env.PREFABS),
      APP: wrap(input.env.APP),
      iconObjects: wrap(input.env.iconObjects),
    };
  }

  async read(key: string): Promise<unknown> {
    const bytes = await this.bytes(key);
    return bytes === null ? null : JSON.parse(bytes) as unknown;
  }

  async bytes(key: string): Promise<string | null> {
    if (this.#env.iconObjects && isIconStorageKey(key)) {
      const value = await this.#env.iconObjects.fetch(`http://icon/${key}`);
      if (value.status === 404) return null;
      if (!value.ok) throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
      return value.text();
    }
    const response = await contentObject(new Request(`http://local/${key}`), key, this.#env);
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new ContentTransportError(response.status, 'Local read refused');
    }
    return response.text();
  }

  write(key: string, value: unknown): Promise<void> {
    return this.send(key, 'PUT', JSON.stringify(value));
  }

  writeBytes(key: string, bytes: string): Promise<void> {
    return this.send(key, 'PUT', bytes);
  }

  delete(key: string): Promise<void> {
    return this.send(key, 'DELETE');
  }

  async list(prefix: string): Promise<string[]> {
    const keys = await this.keys(prefix);
    if (prefix.endsWith('/drafts/')) {
      return keys
        .filter((key) => key.endsWith('.json') && !key.slice(prefix.length).includes('/'))
        .map((key) => key.slice(prefix.length, -5));
    }
    const kind = prefix.slice(0, -1) as TContentKind;
    return [...new Set(keys.map((key) => key.slice(prefix.length).split('/')[0]))]
      .filter((name) => keys.includes(metaPath(kind, name)))
      .sort();
  }

  async keys(prefix: string): Promise<string[]> {
    return (await listContentKeys(this.#env, prefix)).map((one) => one.Key).sort();
  }

  private async send(key: string, method: 'PUT' | 'DELETE', body?: string): Promise<void> {
    if (this.#env.iconObjects && isIconStorageKey(key)) {
      const value = await this.#env.iconObjects.fetch(`http://icon/${key}`, { method, body });
      await value.arrayBuffer();
      if (!value.ok) throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
      return;
    }
    if (key.startsWith(PUBLISHED_PREFIX) || key.startsWith('pages/gone/') || key === ROOTS_PATH || key === GENERATION_PATH) {
      return;
    }
    const parsed = parseContentPath(key);
    if (!parsed || !['meta', 'version', 'draft'].includes(parsed.kind)) {
      throw new ContentError('CONFLICT', 'Unexpected local write');
    }
    const binding = parsed.collection === 'pages' ? this.#env.PAGES : this.#env.PREFABS;
    if (!binding) throw new DevContentFailure(503, 'LOCAL_CONTENT_UNAVAILABLE');
    const response = await binding.fetch(new Request(`http://content/${key.slice(parsed.collection.length + 1)}`, { method, body }));
    const okay = response.ok || (method === 'DELETE' && response.status === 404);
    await response.arrayBuffer();
    if (!okay) throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
  }
}

export class DevPlanningTransport implements IContentTransport {
  readonly #changes = new Map<string, string | null>();

  failed = false;

  constructor(private readonly disk: DevDiskTransport) {}

  private async io<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (error) {
      this.failed = true;
      throw error;
    }
  }

  healthy(): void {
    if (this.failed) throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
  }

  async read(key: string): Promise<unknown> {
    const bytes = await this.bytes(key);
    return bytes === null ? null : JSON.parse(bytes) as unknown;
  }

  bytes(key: string): Promise<string | null> {
    return this.#changes.has(key) ? Promise.resolve(this.#changes.get(key)!) : this.io(() => this.disk.bytes(key));
  }

  write(key: string, value: unknown): Promise<void> {
    return this.writeBytes(key, JSON.stringify(value));
  }

  writeBytes(key: string, bytes: string): Promise<void> {
    this.#changes.delete(key);
    this.#changes.set(key, bytes);
    return Promise.resolve();
  }

  async delete(key: string): Promise<void> {
    if (parseContentPath(key)?.kind === 'entity') {
      for (const child of await this.keys(`${key}/`)) {
        const parsed = parseContentPath(child);
        if (!parsed || !['meta', 'draft', 'version'].includes(parsed.kind)) {
          throw new ContentError('CONFLICT', 'Unknown local content requires inventory');
        }
        await this.delete(child);
      }
    } else {
      this.#changes.delete(key);
      this.#changes.set(key, null);
    }
  }

  async keys(prefix: string): Promise<string[]> {
    const keys = new Set(await this.io(() => this.disk.keys(prefix)));
    for (const [key, value] of this.#changes) {
      if (key.startsWith(prefix)) {
        if (value === null) keys.delete(key);
        else keys.add(key);
      }
    }
    return [...keys].sort();
  }

  list(prefix: string): Promise<string[]> {
    return this.io(() => this.disk.list(prefix));
  }

  plan(): IWrite[] {
    return [...this.#changes].map(([key, body]) => ({ key, body }));
  }

  apply(write: IWrite): Promise<void> {
    return write.body === null ? this.disk.delete(write.key) : this.disk.writeBytes(write.key, write.body);
  }
}
