// Managed-local content state machine, session bootstrap, site icons, and callback guard.
// Pure-JS Node implementation over `ISqlStorage` — zero Durable Objects, zero cloudflare:workers.
import {
  boundedContentValidationIssues,
  CONTENT_COMMAND_PATH,
  ContentError,
  ContentPublisher,
  ContentRepository,
  ContentTransportError,
  createContentSchemas,
  endpointSpecOf,
  homeFrameOf,
  pageAsPrefab,
  prefabAsPage,
  PROJECT_MEMORY_PATH,
  publishedPrefabProjection,
  projectNamespaceOf,
  PublishValidationError,
  startedPage,
} from '@mosetta/content';
import type {
  ContentKind,
  ContentSchemas,
  IContentMeta,
  IContentMutationPort,
  IContentMutationTarget,
  IContentPublicationCatalog,
  IContentReuseInput,
  IContentReuseResult,
  IContentTransport,
  IModuleDescriptor,
  IPageDoc,
  IPrefabDoc,
  TContentCommand,
  TContentMutationResult,
} from '@mosetta/content';
import { replacedPage } from '@mosetta/content/pageEdits';
import { GENERATION_PATH, ICON_PATH, iconDataPath, metaPath, PUBLISHED_PREFIX, publishedKey } from '@mosetta/content/paths';
import { metaRejection, parseContentPath, publishedKeysFrom } from '@mosetta/content/policy';
import { ROOTS_PATH } from '@mosetta/content/roots';
import { ICON_BYTES_MAX, pictureIcon, siteIconAddress, SiteIconError, svgIcon } from '@mosetta/content/siteIcon';
import { SITE_ICON_COMMAND_PATH, siteIconAskOf } from '@mosetta/content/siteIconMutations';
import type { ISiteIconAsk, ISiteIconResult } from '@mosetta/content/siteIconMutations';
import { editorVersionFromCatalog, workbenchPageDocument, workbenchPageMeta } from '@mosetta/scaffold';
import {
  BLOCK_GIVEN_HEADER,
  BLOCK_HEADER,
  BLOCK_ORIGIN_HEADER,
  DEV_SESSION_COOKIE,
  DRAFT_ACCESS_HEADER,
  ENDPOINT_HEADER,
  IDENTITY_HEADER,
  PUBLISH_TARGET_HEADER,
  SERVICE_CALL_HEADER,
  SITE_HEADER,
} from '@mosetta/server-action/core';
import { serverSchemaBuilder } from '@mosetta/server-action/server';
import { contentObject, listContentKeys } from '@mosetta/server/devContent';
import type { IContentEnv } from '@mosetta/server/devContent';
import type { TRequestExecution } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { blockSchemas, settingsIssueLine, treeSettingsIssues } from '@mosetta/settings/check';
import type { ICatalogSettingsEntry } from '@mosetta/settings/check';
import { DevIconObjects } from './devIconObjects';
import { DevProjectMemory, DevProjectMemoryFailure } from './devMemory';
import type { TDevProjectMemoryCommand } from './devMemory';
import type { IFetcher } from './diskFetcher';
import { formatLimitDiagnostic, IntersectionLimitError } from './limits';
import type { ISqlStorage } from './nodeSqlStorage';

export const DEV_CONTENT_PROFILE = 'managed-local-v1';
export const DEV_CONTENT_BOOTSTRAP_PATH = '/__mosetta__/dev/session';
export const DEV_INFO_PATH = '/__mosetta__/dev/info';
export const DEV_TILES_PATH = '/__mosetta_dev__/tiles';
export const DEV_CONTENT_COOKIE = DEV_SESSION_COOKIE;

export interface IVirtualWorkbench {
  readonly meta: IContentMeta;
  readonly doc: Record<string, unknown>;
  readonly editorVersion: string;
  readonly pattern: string;
  readonly metaJson: string;
  readonly docJson: string;
}

const VIRTUAL_WORKBENCH_TARGET: IContentMutationTarget = Object.freeze({
  resourceId: 'virtual-workbench',
  incarnation: 'virtual-workbench',
  accessVersion: 1,
});

const virtualWorkbenchCache = new WeakMap<IFetcher, { readonly raw: string; readonly value: IVirtualWorkbench | null }>();

/**
 * Detects whether a virtual locked `/workbench` page should be synthesized for this dev runtime.
 * Returns `null` if the user already owns `pages/workbench/page.json` on disk (e.g. via eject),
 * or if `@mosetta/editor` is not present in `current/public/modules.json`.
 */
export async function detectVirtualWorkbench(env: IDevContentEnv): Promise<IVirtualWorkbench | null> {
  if (env.PAGES) {
    try {
      const existing = await env.PAGES.fetch('http://pages/workbench/page.json');
      const hasUserWorkbench = existing.status === 200;
      await existing.body?.cancel();
      if (hasUserWorkbench) return null;
    } catch {
      // Fall through to catalog detection if checking pages fails transiently.
    }
  }
  if (!env.FILES) return null;
  let res: Response;
  try {
    res = await env.FILES.fetch('http://files/current/public/modules.json');
  } catch {
    return null;
  }
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  const raw = await res.text();
  const cached = virtualWorkbenchCache.get(env.FILES);
  if (cached && cached.raw === raw) return cached.value;

  let value: IVirtualWorkbench | null = null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      const editorVersion = editorVersionFromCatalog(parsed as readonly { readonly id?: string }[]);
      if (editorVersion !== null) {
        const meta = workbenchPageMeta(true) as unknown as IContentMeta;
        const doc = workbenchPageDocument(editorVersion);
        const pattern = typeof doc.pattern === 'string' ? doc.pattern : '/workbench/{...rest}';
        value = {
          meta,
          doc,
          editorVersion,
          pattern,
          metaJson: JSON.stringify(meta),
          docJson: JSON.stringify(doc),
        };
      }
    }
  } catch {
    value = null;
  }
  virtualWorkbenchCache.set(env.FILES, { raw, value });
  return value;
}

type TDevContentCommand = TContentCommand | { readonly action: 'publishedPrefabs'; readonly input: IContentReuseInput };

const actions = new Set(['publishedPrefabs', 'create', 'fork', 'save', 'discard', 'publish', 'delete', 'move']);
const json = (status: number, value: unknown) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } });
const hash = async (value: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))]
  .map((one) => one.toString(16).padStart(2, '0'))
  .join('');
const same = (a: string, b: string) => a.length === b.length
  && [...a].reduce((difference, one, index) => difference | (one.charCodeAt(0) ^ b.charCodeAt(index)), 0) === 0;
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

async function readBoundedStream(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Uint8Array | null> {
  const reader = body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      size += next.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(next.value);
    }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export class DevContentFailure extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

export function devContentFailure(error: unknown): Response {
  if (error instanceof IntersectionLimitError) {
    return new Response(formatLimitDiagnostic(error), {
      status: error.status,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'x-mosetta-limit-code': error.code,
        'cache-control': 'no-store',
      },
    });
  }
  return error instanceof DevContentFailure
    ? json(error.status, { error: { code: error.code } })
    : json(503, { error: { code: 'LOCAL_CONTENT_UNAVAILABLE' } });
}

export interface IDevContentPrincipal {
  readonly session: string;
  readonly expiresAtMs: number;
  readonly root: string;
}

interface IResource extends Omit<IContentMutationTarget, 'accessVersion'> {
  accessVersion: number;
  readonly kind: ContentKind;
  name: string;
  state: 'live' | 'tombstone';
}

interface IWrite {
  readonly key: string;
  readonly body: string | null;
}

interface IOperation {
  readonly id: string;
  readonly action: string;
  readonly target: IContentMutationTarget;
  state: 'planning' | 'executing' | 'completed' | 'cancelled' | 'uncertain';
  plan?: readonly IWrite[];
  digest?: string;
  progress: number;
}

interface IState {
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

interface IDevStorage {
  readonly env: IContentEnv & { readonly iconObjects?: Pick<DevIconObjects, 'fetch'> };
  readonly check: () => void;
}

/** This binding is private to the local manager, never a module STORE write fallback. */
class DevDiskTransport implements IContentTransport {
  readonly #env: IContentEnv & { readonly iconObjects?: Pick<DevIconObjects, 'fetch'> };

  constructor(input: IDevStorage) {
    const wrap = (binding: IContentEnv['PAGES']) => binding
      ? {
        fetch: (request: string | Request, init?: RequestInit) => {
          input.check();
          return binding.fetch(request, init);
        },
      }
      : undefined;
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
    if (this.#env.iconObjects && (key === ICON_PATH || key === GENERATION_PATH || /^icons\/[a-f0-9]{12}\.json$/.test(key))) {
      const value = await this.#env.iconObjects.fetch('http://icon/' + key);
      if (value.status === 404) return null;
      if (!value.ok) throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
      return value.text();
    }
    const response = await contentObject(new Request('http://local/' + key), key, this.#env);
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
    const kind = prefix.slice(0, -1) as ContentKind;
    return [...new Set(keys.map((key) => key.slice(prefix.length).split('/')[0]))]
      .filter((name) => keys.includes(metaPath(kind, name)))
      .sort();
  }

  async keys(prefix: string): Promise<string[]> {
    return (await listContentKeys(this.#env, prefix)).map((one) => one.Key).sort();
  }

  private async send(key: string, method: 'PUT' | 'DELETE', body?: string): Promise<void> {
    if (this.#env.iconObjects && (key === ICON_PATH || key === GENERATION_PATH || /^icons\/[a-f0-9]{12}\.json$/.test(key))) {
      const value = await this.#env.iconObjects.fetch('http://icon/' + key, { method, body });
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
    const response = await binding.fetch(new Request('http://content/' + key.slice(parsed.collection.length + 1), { method, body }));
    const okay = response.ok || (method === 'DELETE' && response.status === 404);
    await response.arrayBuffer();
    if (!okay) throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
  }
}

class DevPlanningTransport implements IContentTransport {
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
      for (const child of await this.keys(key + '/')) {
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

/** No network, credential or caller-controlled policy is part of this local state machine. */
export class DevContentCommands implements IContentMutationPort {
  #tail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly persistence: IDevContentPersistence,
    private readonly root: string,
    private readonly env: IDevContentEnv & { readonly iconObjects?: Pick<DevIconObjects, 'fetch'> },
    private readonly schemas: ContentSchemas,
    private readonly catalogue: IContentPublicationCatalog,
    private readonly check: () => void,
  ) {}

  async publishedPrefabs(input: IContentReuseInput): Promise<IContentReuseResult> {
    this.check();
    this.state();
    const transport = new DevDiskTransport({ env: this.env, check: this.check });
    return publishedPrefabProjection(transport, projectNamespaceOf(await transport.read('config.json')), input);
  }

  /** Only persisted live resources may contribute public routes; drafts are never scanned. */
  publicPublished(): Promise<string[]> {
    return this.serial(async () => {
      this.check();
      const state = this.state();
      const disk = new DevDiskTransport({ env: this.env, check: this.check });
      const entities = [];
      for (const resource of state.resources) {
        if (resource.state !== 'live' || resource.kind !== 'pages') continue;
        const meta = await disk.read(metaPath('pages', resource.name)) as IContentMeta | null;
        if (!meta || meta.scopeId !== 'common' || meta.accessVersion !== resource.accessVersion || metaRejection(null, meta) || meta.live === null) {
          continue;
        }
        const doc = await disk.read(`pages/${resource.name}/versions/${meta.live}.json`) as { pattern?: unknown } | null;
        entities.push({ name: resource.name, meta, doc });
      }
      return publishedKeysFrom(entities);
    });
  }

  assertQuiescent(): void {
    this.check();
    this.state();
  }

  private serial<T>(run: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(run);
    this.#tail = result.catch(() => undefined);
    return result;
  }

  /** Only the explicit CLI profile may initially inventory its own source files. No later auto-adoption. */
  initialize(): Promise<void> {
    return this.serial(async () => {
      let state = this.persistence.read();
      if (state) {
        if (state.v !== 1 || state.root !== this.root || !state.initialized || state.active) {
          throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
        }
        return;
      }
      state = { v: 1, root: this.root, initialized: false, resources: [], operations: [], active: 'initial-inventory' };
      this.persistence.write(state);
      const transport = new DevDiskTransport({ env: this.env, check: this.check });
      for (const kind of ['pages', 'prefabs'] as const) {
        for (const name of await transport.list(`${kind}/`)) {
          if (!this.schemas.entityName.safeParse(name).success) {
            throw new DevContentFailure(503, 'LOCAL_INVENTORY_REQUIRED');
          }
          const meta = await transport.read(metaPath(kind, name)) as IContentMeta | null;
          if (!meta || meta.scopeId !== 'common' || !Number.isSafeInteger(meta.accessVersion) || meta.accessVersion < 1) {
            throw new DevContentFailure(503, 'LOCAL_INVENTORY_REQUIRED');
          }
          state.resources.push({
            resourceId: crypto.randomUUID(),
            incarnation: crypto.randomUUID(),
            accessVersion: meta.accessVersion,
            kind,
            name,
            state: 'live',
          });
        }
      }
      state.initialized = true;
      state.active = null;
      this.persistence.write(state);
    });
  }

  private async publicIcon(address: string) {
    let current = address;
    for (let redirects = 0; redirects < 5; redirects++) {
      let url: URL;
      try {
        url = new URL(current);
      } catch {
        throw new SiteIconError('The picture URL is invalid.');
      }
      if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
        throw new SiteIconError('An HTTPS picture is required.');
      }
      this.check();
      const response = await fetch(url, { redirect: 'manual', headers: { accept: 'image/*' } });
      if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.has('location')) {
        current = new URL(response.headers.get('location')!, url).href;
        await response.body?.cancel();
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new SiteIconError('The public picture could not be read.');
      }
      const bytes = await readBoundedStream(response.body, ICON_BYTES_MAX);
      if (bytes === null) throw new SiteIconError('The picture is too large.');
      return pictureIcon(bytes, response.headers.get('content-type') ?? '', current);
    }
    throw new SiteIconError('The public picture redirects too many times.');
  }

  /** Local WRITE authority only. The caller never supplies paths or a write plan. */
  siteIcon(raw: ISiteIconAsk): Promise<ISiteIconResult> {
    return this.serial(async () => {
      this.check();
      const state = this.state();
      const ask = siteIconAskOf(raw);
      if (!ask) throw new DevContentFailure(400, 'INVALID_REQUEST');
      const operation: IOperation = {
        id: crypto.randomUUID(),
        action: 'site-icon',
        target: { resourceId: 'fixed-site-icon', incarnation: this.root, accessVersion: 1 },
        state: 'planning',
        progress: 0,
      };
      state.operations.push(operation);
      state.active = operation.id;
      this.persistence.write(state);
      const transport = new DevPlanningTransport(new DevDiskTransport({ env: this.env, check: this.check }));
      try {
        const icon = await this.planSiteIcon(ask, transport);
        await transport.write(GENERATION_PATH, { at: new Date().toISOString(), id: crypto.randomUUID() });
        transport.healthy();
        const plan = transport.plan();
        if (plan.some((write) => write.body === null || (write.key !== ICON_PATH && write.key !== GENERATION_PATH && !/^icons\/[a-f0-9]{12}\.json$/.test(write.key)))) {
          throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
        }
        operation.plan = plan;
        operation.digest = await hash(JSON.stringify(plan));
        operation.state = 'executing';
        this.persistence.write(state);
        for (const write of plan) {
          this.check();
          await transport.apply(write);
          operation.progress += 1;
          this.persistence.write(state);
        }
        operation.state = 'completed';
        state.active = null;
        this.persistence.write(state);
        return { icon };
      } catch (error) {
        const definite = operation.state === 'planning'
          && (error instanceof SiteIconError || error instanceof ContentError)
          && !transport.failed;
        operation.state = definite ? 'cancelled' : 'uncertain';
        state.active = definite ? null : operation.id;
        try {
          this.persistence.write(state);
        } catch {
          // The prior active reservation still blocks every writer.
        }
        throw new DevContentFailure(definite ? 400 : 503, definite ? 'INVALID_ICON' : 'LOCAL_CONTENT_UNCERTAIN');
      }
    });
  }

  private async planSiteIcon(ask: NonNullable<ReturnType<typeof siteIconAskOf>>, transport: DevPlanningTransport): Promise<string | null> {
    if (ask.remove) {
      await transport.write(ICON_PATH, null);
      return null;
    }
    let picture;
    if (ask.svg !== undefined) {
      picture = svgIcon(ask.svg);
    } else if (ask.picture) {
      try {
        picture = pictureIcon(Uint8Array.from(atob(ask.picture.base64), (one) => one.charCodeAt(0)), ask.picture.type);
      } catch {
        throw new SiteIconError('The picture is invalid.');
      }
    } else if (ask.url) {
      picture = await this.publicIcon(ask.url);
    }
    if (!picture) {
      throw new SiteIconError('Supply an SVG, picture or public URL. Local drawing is not configured.');
    }
    const words = 'svg' in picture ? picture.svg : picture.base64;
    const tag = (await hash(picture.type + '\n' + words)).slice(0, 12);
    const key = iconDataPath(tag);
    const bytes = JSON.stringify(picture);
    const before = await transport.bytes(key);
    if (before !== null && before !== bytes) {
      throw new ContentError('CONFLICT', 'An immutable icon name has different bytes.');
    }
    if (before === null) await transport.writeBytes(key, bytes);
    await transport.write(ICON_PATH, { tag, type: picture.type });
    return siteIconAddress(tag);
  }

  /** Trusted read adapter only; a target is metadata and never proof of a mutation right. */
  target(kind: ContentKind, name: string): Promise<IContentMutationTarget | null> {
    return this.serial(() => {
      this.check();
      const state = this.state();
      const resource = state.resources.find((one) => one.state === 'live' && one.kind === kind && one.name === name);
      return Promise.resolve(resource ? this.dto(resource) : null);
    });
  }

  create(input: Parameters<IContentMutationPort['create']>[0]) {
    return this.run('create', input) as ReturnType<IContentMutationPort['create']>;
  }

  fork(input: Parameters<IContentMutationPort['fork']>[0]) {
    return this.run('fork', input) as ReturnType<IContentMutationPort['fork']>;
  }

  save(input: Parameters<IContentMutationPort['save']>[0]) {
    return this.run('save', input);
  }

  discard(input: Parameters<IContentMutationPort['discard']>[0]) {
    return this.run('discard', input);
  }

  publish(input: Parameters<IContentMutationPort['publish']>[0]) {
    return this.run('publish', input) as ReturnType<IContentMutationPort['publish']>;
  }

  delete(input: Parameters<IContentMutationPort['delete']>[0]) {
    return this.run('delete', input);
  }

  move(input: Parameters<IContentMutationPort['move']>[0]) {
    return this.run('move', input) as ReturnType<IContentMutationPort['move']>;
  }

  private state(): IState {
    const value = this.persistence.read();
    if (!value?.initialized || value.root !== this.root || value.active) {
      throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
    }
    return value;
  }

  private dto(resource: IResource): IContentMutationTarget {
    return { resourceId: resource.resourceId, incarnation: resource.incarnation, accessVersion: resource.accessVersion };
  }

  private document(kind: ContentKind, value: unknown): unknown {
    if (!value || typeof value !== 'object' || ['scopeId', 'accessVersion', 'locked', 'versions', 'live'].some((key) => Object.hasOwn(value, key))) {
      throw new ContentError('CONFLICT', 'Invalid document');
    }
    const parsed = (kind === 'pages' ? this.schemas.pageDoc : this.schemas.prefabDoc).safeParse(value);
    if (!parsed.success) throw new ContentError('CONFLICT', 'Invalid document');
    return clone(parsed.data);
  }

  private async moveFiles(
    transport: DevPlanningTransport,
    kind: ContentKind,
    name: string,
    destination: string,
    meta: IContentMeta,
    version: number,
  ): Promise<void> {
    if (destination === name) {
      await transport.write(metaPath(kind, name), { ...meta, accessVersion: version + 1 });
      return;
    }
    if ((await transport.keys(`${kind}/${destination}/`)).length) {
      throw new ContentError('ALREADY_EXISTS', 'Destination exists');
    }
    for (const key of await transport.keys(`${kind}/${name}/`)) {
      const parsed = parseContentPath(key);
      if (!parsed || !['meta', 'version', 'draft'].includes(parsed.kind)) {
        throw new ContentError('CONFLICT', 'Unknown local content requires inventory');
      }
      if (parsed.kind === 'meta') continue;
      const bytes = await transport.bytes(key);
      if (bytes === null) throw new ContentError('CONFLICT', 'Local source changed');
      await transport.writeBytes(`${kind}/${destination}/${key.slice(`${kind}/${name}/`.length)}`, bytes);
    }
    await transport.write(metaPath(kind, destination), { ...meta, accessVersion: version + 1 });
    await transport.delete(`${kind}/${name}`);
  }

  private async executeMutationAction(
    action: string,
    input: Record<string, unknown>,
    resource: IResource,
    state: IState,
    transport: DevPlanningTransport,
    repository: ContentRepository,
    meta: IContentMeta | null,
  ): Promise<Record<string, unknown>> {
    const { kind, name } = resource;
    const result: Record<string, unknown> = {};
    if (action === 'create') {
      let document = this.document(kind, input.document);
      if (kind === 'pages' && input.preset) {
        const published = async (collection: ContentKind, entity: string): Promise<IPageDoc | null> => {
          try {
            const loaded = await repository.load(collection, entity);
            return collection === 'prefabs' ? prefabAsPage(loaded.doc as IPrefabDoc) : loaded.doc as IPageDoc;
          } catch (error) {
            if (error instanceof ContentError && ['NOT_FOUND', 'NO_REVISION'].includes(error.code)) return null;
            throw error;
          }
        };
        const preset = await published('prefabs', 'pagePreset');
        const home = preset ? null : await published('pages', 'home');
        const blocks = preset ? preset.children ?? [] : home ? homeFrameOf(home.children ?? []) : [];
        const page = document as IPageDoc;
        const placed = startedPage(blocks, page.children ?? []);
        if (placed.started) {
          document = this.document(kind, { ...page, children: placed.children });
          result.started = preset ? 'pagePreset' : 'home';
        }
      }
      result.draftId = await repository.create(kind, name, document, 'common', input.type as 'page' | 'unit' | undefined);
      result.target = this.dto(resource);
      return result;
    }
    if (action === 'fork') {
      const source = input.source as { document?: unknown; revision?: number } | null;
      if (
        !source
        || Object.keys(source).some((key) => key !== 'document' && key !== 'revision')
        || (Object.hasOwn(source, 'document') && Object.hasOwn(source, 'revision'))
      ) {
        throw new ContentError('CONFLICT', 'Invalid fork');
      }
      if (source.revision !== undefined && (!Number.isSafeInteger(source.revision) || source.revision < 1)) {
        throw new ContentError('CONFLICT', 'Invalid revision');
      }
      const forked = Object.hasOwn(source, 'document')
        ? await repository.forkDraft(kind, name, this.document(kind, source.document))
        : await repository.createDraft(kind, name, source.revision);
      if (endpointSpecOf(forked.doc)?.kind !== meta!.endpoint) {
        throw new ContentError('CONFLICT', 'Endpoint kind is immutable');
      }
      result.draftId = forked.id;
      return result;
    }
    if (action === 'save') {
      let next = this.document(kind, input.document);
      if (input.replacement) {
        const old = (await repository.loadDraft<Record<string, unknown>>(kind, name, input.draftId as string)).doc;
        if (!Number.isSafeInteger(old.seq) || (old.seq as number) < 1 || (old.seq as number) >= Number.MAX_SAFE_INTEGER) {
          throw new ContentError('CONFLICT', 'Invalid sequence');
        }
        const proposed = next as Record<string, unknown>;
        const fields = Object.fromEntries(
          ['createdAt', 'title', 'baseRev'].filter((key) => Object.hasOwn(old, key)).map((key) => [key, old[key]]),
        );
        const previous = kind === 'prefabs' ? prefabAsPage(old as unknown as IPrefabDoc) : old as unknown as IPageDoc;
        const page = kind === 'prefabs' ? prefabAsPage(proposed as unknown as IPrefabDoc) : proposed as unknown as IPageDoc;
        const replaced = { ...replacedPage(previous, { ...page, ...fields }), seq: proposed.seq as number };
        next = kind === 'prefabs' ? pageAsPrefab(replaced) : replaced;
      }
      if (endpointSpecOf(next)?.kind !== meta!.endpoint) {
        throw new ContentError('CONFLICT', 'Endpoint kind is immutable');
      }
      await repository.saveDraft(kind, name, input.draftId as string, next);
      return result;
    }
    if (action === 'discard') {
      await repository.discardDraft(kind, name, input.draftId as string);
      return result;
    }
    if (action === 'publish') {
      const draft = await repository.loadDraft(kind, name, input.draftId as string);
      if (endpointSpecOf(draft.doc)?.kind !== meta!.endpoint) {
        throw new ContentError('CONFLICT', 'Endpoint kind is immutable');
      }
      const publisher = new ContentPublisher(
        repository,
        this.catalogue,
        transport,
        (page, descriptors) => treeSettingsIssues(page, blockSchemas(descriptors as readonly ICatalogSettingsEntry[])).map(settingsIssueLine),
      );
      result.live = await publisher.publish(this.schemas, { kind, name, draftId: input.draftId as string, title: input.title as string | undefined });
      return result;
    }
    if (action === 'delete') {
      await repository.delete(kind, name);
      return result;
    }
    if (input.scopeId !== 'common' || !this.schemas.entityName.safeParse(input.name ?? name).success) {
      throw new ContentError('CONFLICT', 'Local profile has one scope');
    }
    const destination = (input.name as string | undefined) ?? name;
    if (kind === 'pages' && destination === 'workbench' && destination !== name && await detectVirtualWorkbench(this.env)) {
      throw new ContentError('LOCKED', 'Platform resource');
    }
    if (destination !== name && state.resources.some((one) => one.state === 'live' && one.kind === kind && one.name === destination)) {
      throw new ContentError('ALREADY_EXISTS', 'Destination exists');
    }
    await this.moveFiles(transport, kind, name, destination, meta!, resource.accessVersion);
    result.target = { ...this.dto(resource), accessVersion: resource.accessVersion + 1 };
    return result;
  }

  private run(action: string, raw: unknown): Promise<TContentMutationResult<Record<string, unknown>>> {
    return this.serial(async () => {
      this.check();
      const state = this.state();
      let operation: IOperation | null = null;
      let transport: DevPlanningTransport | null = null;
      let created = false;
      try {
        const input = clone(raw) as Record<string, unknown>;
        const allowed = action === 'create'
          ? ['kind', 'name', 'scopeId', 'document', 'type', 'preset']
          : action === 'fork'
            ? ['target', 'source']
            : action === 'save'
              ? ['target', 'draftId', 'document', 'replacement']
              : action === 'discard'
                ? ['target', 'draftId']
                : action === 'publish'
                  ? ['target', 'draftId', 'title']
                  : action === 'move'
                    ? ['target', 'scopeId', 'name']
                    : ['target'];
        if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => !allowed.includes(key))) {
          return { ok: false, code: 'INVALID_INPUT' };
        }
        if (
          (['save', 'discard', 'publish'].includes(action) && !this.schemas.draftId.safeParse(input.draftId).success)
          || (input.title !== undefined && (typeof input.title !== 'string' || input.title.length > 200))
          || (input.replacement !== undefined && typeof input.replacement !== 'boolean')
        ) {
          return { ok: false, code: 'INVALID_INPUT' };
        }
        let resource: IResource;
        if (action === 'create') {
          if (
            (input.kind !== 'pages' && input.kind !== 'prefabs')
            || !this.schemas.entityName.safeParse(input.name).success
            || input.scopeId !== 'common'
            || (input.type !== undefined && input.type !== 'unit' && input.type !== 'page')
            || (input.preset !== undefined && typeof input.preset !== 'boolean')
          ) {
            return { ok: false, code: 'INVALID_INPUT' };
          }
          if (input.kind === 'pages' && input.name === 'workbench' && await detectVirtualWorkbench(this.env)) {
            throw new ContentError('LOCKED', 'Platform resource');
          }
          if (state.resources.some((one) => one.state === 'live' && one.kind === input.kind && one.name === input.name)) {
            throw new ContentError('ALREADY_EXISTS', 'Resource exists');
          }
          resource = {
            resourceId: crypto.randomUUID(),
            incarnation: crypto.randomUUID(),
            accessVersion: 1,
            kind: input.kind,
            name: input.name as string,
            state: 'live',
          };
          created = true;
        } else {
          const target = input.target as IContentMutationTarget | undefined;
          if (!target || Object.keys(target).some((key) => !['resourceId', 'incarnation', 'accessVersion'].includes(key))) {
            return { ok: false, code: 'INVALID_INPUT' };
          }
          if (target.resourceId === VIRTUAL_WORKBENCH_TARGET.resourceId && await detectVirtualWorkbench(this.env)) {
            throw new ContentError('LOCKED', 'Platform resource');
          }
          const found = state.resources.find((one) => one.resourceId === target.resourceId && one.state === 'live');
          if (!found) throw new ContentError('NOT_FOUND', 'Unknown resource');
          if (found.incarnation !== target.incarnation || found.accessVersion !== target.accessVersion) {
            throw new ContentError('CONFLICT', 'Resource changed');
          }
          resource = found;
        }
        const { kind, name } = resource;
        operation = { id: crypto.randomUUID(), action, target: this.dto(resource), state: 'planning', progress: 0 };
        state.operations.push(operation);
        state.active = operation.id;
        if (created) state.resources.push(resource);
        this.persistence.write(state);
        transport = new DevPlanningTransport(new DevDiskTransport({ env: this.env, check: this.check }));
        const repository = new ContentRepository(transport);
        if (created && (await transport.keys(`${kind}/${name}/`)).length) {
          throw new ContentError('ALREADY_EXISTS', 'Retained content exists');
        }
        const meta = created ? null : await repository.meta(kind, name);
        if (meta && (meta.scopeId !== 'common' || meta.accessVersion !== resource.accessVersion)) {
          throw new ContentError('CONFLICT', 'Local ownership projection changed');
        }
        if (meta?.locked) throw new ContentError('LOCKED', 'Platform resource');
        const result = await this.executeMutationAction(action, input, resource, state, transport, repository, meta);
        transport.healthy();
        const plan = transport.plan();
        const bytes = JSON.stringify(plan);
        if (new TextEncoder().encode(bytes).length > 16 * 1024 * 1024 || plan.length > 512) {
          throw new ContentError('TOO_LARGE', 'Local content plan is too large');
        }
        operation.plan = plan;
        operation.digest = await hash(bytes);
        operation.state = 'executing';
        this.persistence.write(state);
        for (const write of plan) {
          this.check();
          await transport.apply(write);
          operation.progress += 1;
          this.persistence.write(state);
        }
        if (action === 'delete') {
          resource.state = 'tombstone';
          resource.accessVersion += 1;
        }
        if (action === 'move') {
          resource.name = (input.name as string | undefined) ?? name;
          resource.accessVersion += 1;
        }
        operation.state = 'completed';
        state.active = null;
        this.persistence.write(state);
        return { ok: true, ...result };
      } catch (error) {
        if (operation) {
          const definite = (operation.state === 'planning' && error instanceof ContentError && !transport?.failed)
            || (operation.state === 'planning' && error instanceof PublishValidationError && !transport?.failed);
          operation.state = definite ? 'cancelled' : 'uncertain';
          if (definite) {
            state.active = null;
            if (created) state.resources.find((one) => one.resourceId === operation!.target.resourceId)!.state = 'tombstone';
          } else {
            state.active = operation.id;
          }
          try {
            this.persistence.write(state);
          } catch {
            throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
          }
        }
        if (operation?.state === 'uncertain') throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
        if (error instanceof PublishValidationError) {
          this.check();
          return { ok: false, code: 'PUBLISH_VALIDATION', issues: boundedContentValidationIssues(error.issues) };
        }
        if (error instanceof ContentError) return { ok: false, code: error.code as 'CONFLICT' };
        throw error instanceof DevContentFailure ? error : new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
      }
    });
  }
}

export interface IDevContentEnv extends IContentEnv {
  readonly DEV_CONTENT_PROFILE?: string;
  readonly DEV_CONTENT_ROOT?: string;
  readonly DEV_CONTENT_BOOTSTRAP?: string;
  readonly DEV_CONTENT_BOOTSTRAP_EXPIRES?: string;
  readonly DEV_CONTENT_PROJECT?: DevContentProject;
  readonly DEFAULT_PROVIDER_ORIGIN?: string;
  readonly FILES?: IFetcher;
  readonly DEV_APP_ROOT?: string;
}

export interface IDevContentCallbackProps {
  readonly origin: string;
  readonly principal: IDevContentPrincipal;
}

/** Private local content manager backed by its own SQLite file, physically separate from app DATABASE. */
export class DevContentProject {
  private readonly commands: DevContentCommands;

  private readonly iconObjects: DevIconObjects;

  private readonly memory: DevProjectMemory;

  private readonly ready: Promise<void>;

  private principal: IDevContentPrincipal | null = null;

  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly storage: ISqlStorage, private readonly env: IDevContentEnv) {
    if (env.DEV_CONTENT_PROFILE !== DEV_CONTENT_PROFILE || !/^[a-f0-9]{64}$/.test(env.DEV_CONTENT_ROOT ?? '')) {
      throw new DevContentFailure(503, 'LOCAL_PROFILE_REQUIRED');
    }
    this.storage.sql.exec('CREATE TABLE IF NOT EXISTS dev_content_state (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL); CREATE TABLE IF NOT EXISTS dev_content_sessions (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS dev_content_bootstrap (hash TEXT PRIMARY KEY);');
    const sql = this.storage.sql;
    const persistence: IDevContentPersistence = {
      read: () => {
        const row = sql.exec<{ json: string }>('SELECT json FROM dev_content_state WHERE id = 1').toArray()[0];
        return row ? JSON.parse(row.json) as IState : null;
      },
      write: (value) => {
        sql.exec('INSERT INTO dev_content_state (id,json) VALUES (1,?) ON CONFLICT(id) DO UPDATE SET json = excluded.json', JSON.stringify(value));
      },
    };
    const catalogue = {
      descriptors: async () => {
        this.check();
        const response = await env.FILES?.fetch('http://files/current/public/modules.json');
        if (!response?.ok) throw new DevContentFailure(503, 'LOCAL_CATALOGUE_UNAVAILABLE');
        return response.json() as Promise<IModuleDescriptor[]>;
      },
    };
    this.iconObjects = new DevIconObjects(this.storage, () => this.check());
    const commands = new DevContentCommands(
      persistence,
      env.DEV_CONTENT_ROOT!,
      { ...env, iconObjects: this.iconObjects },
      createContentSchemas(serverSchemaBuilder),
      catalogue,
      () => this.check(),
    );
    this.commands = commands;
    this.memory = new DevProjectMemory(
      this.storage,
      env.DEV_CONTENT_ROOT!,
      () => {
        if (!this.principal || !/^[a-f0-9]{64}$/.test(this.principal.session)) {
          throw new DevContentFailure(403, 'LOCAL_WRITE_PRINCIPAL_REQUIRED');
        }
        this.check();
      },
      () => commands.assertQuiescent(),
    );
    // Initialization is an explicit server profile operation, not a caller-authorized mutation.
    this.ready = (async () => {
      this.principal = { session: 'initial-inventory', root: env.DEV_CONTENT_ROOT!, expiresAtMs: Number.MAX_SAFE_INTEGER };
      try {
        await commands.initialize();
      } catch (error) {
        if (!(error instanceof DevContentFailure) || error.status !== 503) throw error;
      } finally {
        this.principal = null;
      }
    })();
  }

  close(): void {
    this.storage.close();
  }

  private check(): void {
    this.validate(this.principal);
  }

  private validate(principal: IDevContentPrincipal | null): void {
    const at = Date.now();
    if (!principal || principal.root !== this.env.DEV_CONTENT_ROOT || principal.expiresAtMs <= at) {
      throw new DevContentFailure(403, 'LOCAL_WRITE_PRINCIPAL_REQUIRED');
    }
    if (
      !['initial-inventory', 'managed-read'].includes(principal.session)
      && !this.storage.sql
        .exec('SELECT hash FROM dev_content_sessions WHERE hash = ? AND expires_at >= ? AND expires_at > ?', principal.session, principal.expiresAtMs, at)
        .toArray().length
    ) {
      throw new DevContentFailure(403, 'LOCAL_WRITE_PRINCIPAL_REQUIRED');
    }
  }

  async authorize(principal: IDevContentPrincipal): Promise<boolean> {
    await this.ready;
    try {
      this.validate(principal);
      return true;
    } catch {
      return false;
    }
  }

  async bootstrap(key: string): Promise<{ cookie: string; expiresAtMs: number } | { error: { status: number; code: string } }> {
    await this.ready;
    const bootstrapExpires = Number(this.env.DEV_CONTENT_BOOTSTRAP_EXPIRES);
    if (!same(key, this.env.DEV_CONTENT_BOOTSTRAP ?? '') || key.length < 64 || !Number.isSafeInteger(bootstrapExpires) || bootstrapExpires <= Date.now()) {
      return { error: { status: 403, code: 'LOCAL_WRITE_PRINCIPAL_REQUIRED' } };
    }
    const digest = await hash(key);
    if (this.storage.sql.exec('SELECT hash FROM dev_content_bootstrap WHERE hash = ?', digest).toArray().length) {
      return { error: { status: 403, code: 'LOCAL_BOOTSTRAP_USED' } };
    }
    const cookie = crypto.randomUUID() + crypto.randomUUID();
    const expiresAtMs = Date.now() + 8 * 60 * 60 * 1000;
    const sessionHash = await hash(cookie);
    this.storage.transaction(() => {
      this.storage.sql.exec('INSERT INTO dev_content_bootstrap(hash) VALUES (?)', digest);
      this.storage.sql.exec('INSERT INTO dev_content_sessions(hash,expires_at) VALUES (?,?)', sessionHash, expiresAtMs);
    });
    return { cookie, expiresAtMs };
  }

  async context(cookie: string | null, verifiedWrite: boolean): Promise<IDevContentPrincipal | null> {
    await this.ready;
    if (verifiedWrite) {
      const session = await hash(crypto.randomUUID());
      const expiresAtMs = Date.now() + 60_000;
      this.storage.sql.exec('INSERT INTO dev_content_sessions(hash,expires_at) VALUES (?,?)', session, expiresAtMs);
      return { session, expiresAtMs, root: this.env.DEV_CONTENT_ROOT! };
    }
    if (!cookie) return null;
    const session = await hash(cookie);
    const row = this.storage.sql
      .exec<{ expires_at: number }>('SELECT expires_at FROM dev_content_sessions WHERE hash = ? AND expires_at > ?', session, Date.now())
      .toArray()[0];
    return row ? { session, expiresAtMs: Math.min(row.expires_at, Date.now() + 60_000), root: this.env.DEV_CONTENT_ROOT! } : null;
  }

  icon(principal: IDevContentPrincipal, ask: ISiteIconAsk): Promise<{ status: number; body: unknown }> {
    const run = async () => {
      await this.ready;
      this.principal = principal;
      try {
        this.check();
        this.memory.assertQuiescent();
        return { status: 200, body: await this.commands.siteIcon(ask) };
      } catch (error) {
        const safe = error instanceof DevContentFailure ? error : new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
        return { status: safe.status, body: { error: { code: safe.code } } };
      } finally {
        this.principal = null;
      }
    };
    const result = this.tail.then(run);
    this.tail = result.catch(() => undefined);
    return result;
  }

  command(principal: IDevContentPrincipal, command: TDevContentCommand): Promise<{ status: number; body: unknown }> {
    const run = async () => {
      await this.ready;
      this.principal = principal;
      try {
        this.check();
        this.memory.assertQuiescent();
        const method = this.commands[command.action] as (input: TDevContentCommand['input']) => Promise<unknown>;
        return { status: 200, body: await method.call(this.commands, command.input) };
      } catch (error) {
        const safe = error instanceof DevContentFailure ? error : new DevContentFailure(503, 'LOCAL_CONTENT_UNAVAILABLE');
        return { status: safe.status, body: { error: { code: safe.code } } };
      } finally {
        this.principal = null;
      }
    };
    const result = this.tail.then(run);
    this.tail = result.catch(() => undefined);
    return result;
  }

  projectMemory(principal: IDevContentPrincipal, command: TDevProjectMemoryCommand): Promise<{ status: number; body: unknown }> {
    const run = async () => {
      await this.ready;
      this.principal = principal;
      try {
        return { status: 200, body: await this.memory.command(command) };
      } catch (error) {
        const safe = error instanceof DevContentFailure || error instanceof DevProjectMemoryFailure
          ? error
          : new DevContentFailure(503, 'LOCAL_MEMORY_UNAVAILABLE');
        return { status: safe.status, body: { error: { code: safe.code } } };
      } finally {
        this.principal = null;
      }
    };
    const result = this.tail.then(run);
    this.tail = result.catch(() => undefined);
    return result;
  }

  revokeSession(principal: IDevContentPrincipal): Promise<{ status: number; body: unknown }> {
    const run = async () => {
      await this.ready;
      try {
        this.storage.transaction(() => {
          if (!/^[a-f0-9]{64}$/.test(principal.session)) {
            throw new DevContentFailure(403, 'LOCAL_WRITE_PRINCIPAL_REQUIRED');
          }
          this.validate(principal);
          this.storage.sql.exec('DELETE FROM dev_content_sessions WHERE hash=?', principal.session);
        });
        return { status: 200, body: { ok: true } };
      } catch {
        return { status: 403, body: { error: { code: 'LOCAL_WRITE_PRINCIPAL_REQUIRED' } } };
      }
    };
    const result = this.tail.then(run);
    this.tail = result.catch(() => undefined);
    return result;
  }

  async target(kind: ContentKind, name: string): Promise<IContentMutationTarget | null> {
    await this.ready;
    this.memory.assertQuiescent();
    const row = this.storage.sql.exec<{ json: string }>('SELECT json FROM dev_content_state WHERE id = 1').toArray()[0];
    const state = row ? JSON.parse(row.json) as IState : null;
    if (!state?.initialized || state.active) throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
    const resource = state.resources.find((one) => one.state === 'live' && one.kind === kind && one.name === name);
    return resource ? { resourceId: resource.resourceId, incarnation: resource.incarnation, accessVersion: resource.accessVersion } : null;
  }

  /** Private reads serialize bytes and their authoritative tuple with every local mutation. */
  private readRun<T>(run: () => Promise<T>, principal?: IDevContentPrincipal): Promise<T> {
    const queued = async () => {
      await this.ready;
      this.principal = principal ?? { session: 'managed-read', root: this.env.DEV_CONTENT_ROOT!, expiresAtMs: Date.now() + 10_000 };
      try {
        this.check();
        this.memory.assertQuiescent();
        return await run();
      } finally {
        this.principal = null;
      }
    };
    const result = this.tail.then(queued);
    this.tail = result.catch(() => undefined);
    return result;
  }

  previewTarget(principal: IDevContentPrincipal, kind: ContentKind, name: string): Promise<IContentMutationTarget | null> {
    return this.readRun(() => this.commands.target(kind, name), principal);
  }

  readManaged(
    key: string,
    etag: string | null,
    principal?: IDevContentPrincipal,
    expected?: IContentMutationTarget,
  ): Promise<{ status: number; body: string | null; etag?: string; target?: IContentMutationTarget }> {
    return this.readRun(async () => {
      if (key === ICON_PATH || key === GENERATION_PATH || /^icons\/[a-f0-9]{12}\.json$/.test(key)) {
        this.commands.assertQuiescent();
        this.memory.assertQuiescent();
        const body = await new DevDiskTransport({ env: { ...this.env, iconObjects: this.iconObjects }, check: () => this.check() }).bytes(key);
        if (body === null) return { status: 404, body: null };
        const actual = '"' + await hash(body) + '"';
        return { status: etag === actual ? 304 : 200, body: etag === actual ? null : body, etag: actual };
      }
      const parsed = parseContentPath(key);
      if (!parsed || !('name' in parsed) || !['meta', 'draft', 'version'].includes(parsed.kind)) {
        throw new DevContentFailure(403, 'UNMANAGED_CONTENT');
      }
      const target = await this.commands.target(parsed.collection, parsed.name);
      if (!target) {
        if (parsed.collection === 'pages' && parsed.name === 'workbench') {
          const vw = await detectVirtualWorkbench(this.env);
          if (vw) {
            if (expected && JSON.stringify(VIRTUAL_WORKBENCH_TARGET) !== JSON.stringify(expected)) {
              return { status: 404, body: null };
            }
            const body = parsed.kind === 'meta'
              ? vw.metaJson
              : parsed.kind === 'version' && parsed.rev === 1
                ? vw.docJson
                : null;
            if (body !== null) {
              const actual = '"' + await hash(body) + '"';
              return { status: etag === actual ? 304 : 200, body: etag === actual ? null : body, etag: actual, target: VIRTUAL_WORKBENCH_TARGET };
            }
          }
        }
        return { status: 404, body: null };
      }
      if (expected && JSON.stringify(target) !== JSON.stringify(expected)) {
        return { status: 404, body: null };
      }
      const body = await new DevDiskTransport({ env: this.env, check: () => this.check() }).bytes(key);
      if (body === null) return { status: 404, body: null };
      const actual = '"' + await hash(body) + '"';
      return { status: etag === actual ? 304 : 200, body: etag === actual ? null : body, etag: actual, target };
    }, principal);
  }

  publicPublished(): Promise<string[]> {
    return this.readRun(() => this.commands.publicPublished());
  }

  listManaged(
    prefix: string,
    principal?: IDevContentPrincipal,
  ): Promise<{ Key: string; Size: number; ETag: string; Target: IContentMutationTarget }[]> {
    return this.readRun(async () => {
      const result: { Key: string; Size: number; ETag: string; Target: IContentMutationTarget }[] = [];
      const disk = new DevDiskTransport({ env: this.env, check: () => this.check() });
      for (const key of await disk.keys(prefix)) {
        const parsed = parseContentPath(key);
        if (!parsed || !('name' in parsed) || !['meta', 'draft', 'version'].includes(parsed.kind)) continue;
        const target = await this.commands.target(parsed.collection, parsed.name);
        if (!target) continue;
        const bytes = await disk.bytes(key);
        if (bytes === null) continue;
        result.push({
          Key: key,
          Size: new TextEncoder().encode(bytes).length,
          ETag: '"' + await hash(bytes) + '"',
          Target: target,
        });
      }
      return result;
    }, principal);
  }
}

function project(env: IDevContentEnv): DevContentProject {
  if (env.DEV_CONTENT_PROFILE !== DEV_CONTENT_PROFILE || !env.DEV_CONTENT_PROJECT || !env.DEV_CONTENT_ROOT) {
    throw new DevContentFailure(503, 'LOCAL_PROFILE_REQUIRED');
  }
  return env.DEV_CONTENT_PROJECT;
}

export function devContentContext(request: Request, env: IDevContentEnv, verifiedWrite: boolean): Promise<IDevContentPrincipal | null> {
  if (env.DEV_CONTENT_PROFILE !== DEV_CONTENT_PROFILE) return Promise.resolve(null);
  if (!verifiedWrite && (request.headers.has('authorization') || new URL(request.url).searchParams.has('X-Amz-Signature'))) {
    return Promise.resolve(null);
  }
  const browserRead = ['GET', 'HEAD'].includes(request.method)
    && !request.headers.has('origin')
    && request.headers.get('sec-fetch-site') === 'same-origin';
  if (!verifiedWrite && request.headers.get('origin') !== new URL(request.url).origin && !browserRead) {
    return Promise.resolve(null);
  }
  const values = (request.headers.get('cookie') ?? '')
    .split(';')
    .map((one) => one.trim())
    .filter((one) => one.startsWith(DEV_CONTENT_COOKIE + '='));
  const cookie = values.length === 1 ? values[0].slice(DEV_CONTENT_COOKIE.length + 1) : null;
  if (!verifiedWrite && !cookie) return Promise.resolve(null);
  return project(env).context(cookie, verifiedWrite);
}

/**
 * Checks whether a safe browser navigation (`GET`/`HEAD`) carries a valid local developer session
 * cookie. Unlike `devContentContext`, this accepts top-level navigations (`Sec-Fetch-Site: none`
 * or absent) so the browser redirect from `/__mosetta__/dev/session` to `/workbench` succeeds.
 * Never grants write authority to any isolate.
 */
export async function hasDevSessionCookie(request: Request, env: IDevContentEnv): Promise<boolean> {
  if (env.DEV_CONTENT_PROFILE !== DEV_CONTENT_PROFILE) return false;
  if ((await devContentContext(request, env, false)) !== null) return true;
  if (!['GET', 'HEAD'].includes(request.method)) return false;
  const url = new URL(request.url);
  if (request.headers.has('authorization') || url.searchParams.has('X-Amz-Signature')) return false;
  const origin = request.headers.get('origin');
  if (origin !== null && origin !== url.origin) return false;
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite !== null && fetchSite !== 'same-origin' && fetchSite !== 'none') return false;
  const values = (request.headers.get('cookie') ?? '')
    .split(';')
    .map((one) => one.trim())
    .filter((one) => one.startsWith(DEV_CONTENT_COOKIE + '='));
  const cookie = values.length === 1 ? values[0].slice(DEV_CONTENT_COOKIE.length + 1) : null;
  if (!cookie) return false;
  return (await project(env).context(cookie, false)) !== null;
}

export async function handleDevContentBootstrap(request: Request, env: IDevContentEnv, path: string): Promise<Response | null> {
  if (path !== DEV_CONTENT_BOOTSTRAP_PATH) return null;
  try {
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.origin !== new URL(env.DEFAULT_PROVIDER_ORIGIN!).origin || url.searchParams.size !== 1) {
      throw new DevContentFailure(403, 'LOCAL_WRITE_PRINCIPAL_REQUIRED');
    }
    const result = await project(env).bootstrap(url.searchParams.get('key') ?? '');
    if ('error' in result) return json(result.error.status, { error: { code: result.error.code } });
    return new Response(null, {
      status: 303,
      headers: {
        location: '/workbench',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'set-cookie': `${DEV_CONTENT_COOKIE}=${result.cookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${url.protocol === 'https:' ? '; Secure' : ''}`,
      },
    });
  } catch (error) {
    return devContentFailure(error);
  }
}

export async function handleDevContentCommands(
  request: Request,
  env: IDevContentEnv,
  principal: IDevContentPrincipal | null,
  path: string,
): Promise<Response | null> {
  if (path !== CONTENT_COMMAND_PATH) return null;
  try {
    if (!principal) throw new DevContentFailure(403, 'LOCAL_WRITE_PRINCIPAL_REQUIRED');
    if (request.method !== 'POST') return json(405, { error: { code: 'METHOD' } });
    if (new URL(request.url).search || Number(request.headers.get('content-length') ?? 0) > 16 * 1024 * 1024) {
      throw new DevContentFailure(400, 'INVALID_REQUEST');
    }
    const text = await request.text();
    if (new TextEncoder().encode(text).length > 16 * 1024 * 1024) return json(413, { error: { code: 'TOO_LARGE' } });
    const command = JSON.parse(text) as TDevContentCommand;
    if (!command || Object.keys(command).some((key) => key !== 'action' && key !== 'input') || !actions.has(command.action) || !command.input || typeof command.input !== 'object') {
      throw new DevContentFailure(400, 'INVALID_REQUEST');
    }
    const reply = await project(env).command(principal, command);
    return json(reply.status, reply.body);
  } catch (error) {
    return devContentFailure(error);
  }
}

/** The callback binding is fresh for one invocation. Neither the cookie nor an identity header crosses it. */
export function devContentExecution(
  principal: IDevContentPrincipal | null,
  env: IDevContentEnv,
  ctx: IHostContext | undefined,
  origin: string,
): TRequestExecution {
  return async (request, target) => {
    if (!principal) return { request, callerOutbound: null };
    const entrypoint = ctx?.exports?.DevCallerOutbound as
      | ((options: { props: IDevContentCallbackProps }) => { fetch(request: Request): Promise<Response> })
      | undefined;
    // Local code is admitted by its actual private provider and integrity, not a module namespace.
    const privateBase = new URL('private/', env.DEFAULT_PROVIDER_ORIGIN).href;
    if (
      !principal
      || !(await project(env).authorize(principal))
      || !target.source
      || target.source.store !== 'provider-private'
      || !target.sourceUrl?.startsWith(privateBase)
      || !target.source.integrity
      || typeof entrypoint !== 'function'
    ) {
      return { request, callerOutbound: null };
    }
    return { request, callerOutbound: entrypoint({ props: { origin, principal: { ...principal } } }) };
  };
}

export function devContentCallbackRequest(request: Request, props: IDevContentCallbackProps): Request {
  const url = new URL(request.url);
  if (
    !props?.principal
    || !/^[a-f0-9]{64}$/.test(props.principal.root)
    || !/^[a-f0-9]{64}$/.test(props.principal.session)
    || !Number.isSafeInteger(props.principal.expiresAtMs)
    || url.origin !== props.origin
    || props.principal.expiresAtMs <= Date.now()
    || request.headers.has('authorization')
    || request.headers.has('cookie')
    || !(
      ([CONTENT_COMMAND_PATH, PROJECT_MEMORY_PATH, SITE_ICON_COMMAND_PATH].includes(url.pathname) && request.method === 'POST')
      || (url.pathname.startsWith('/api/server-action/') && ['GET', 'POST', 'HEAD'].includes(request.method))
      || (['/__mosetta__/project', '/__mosetta__/scopes', '/__mosetta__/preview/open'].includes(url.pathname) && request.method === 'GET')
    )
  ) {
    throw new DevContentFailure(403, 'LOCAL_CALLBACK_REFUSED');
  }
  const headers = new Headers(request.headers);
  for (const name of [
    IDENTITY_HEADER,
    SERVICE_CALL_HEADER,
    SITE_HEADER,
    BLOCK_GIVEN_HEADER,
    BLOCK_HEADER,
    BLOCK_ORIGIN_HEADER,
    DRAFT_ACCESS_HEADER,
    ENDPOINT_HEADER,
    PUBLISH_TARGET_HEADER,
    'x-mosetta-project-access',
    'x-mosetta-vouched',
    'x-mosetta-service-site',
    'x-mosetta-service-person',
    'x-mosetta-service-block',
    'x-mosetta-service-code',
  ]) {
    headers.delete(name);
  }
  const init: RequestInit & { duplex?: 'half' } = { headers, redirect: 'manual' };
  if (request.body !== null && request.method !== 'GET' && request.method !== 'HEAD') {
    init.duplex = 'half';
  }
  return new Request(request, init);
}

export function verifyDevContentPrincipal(env: IDevContentEnv, principal: IDevContentPrincipal): Promise<boolean> {
  return project(env).authorize(principal);
}

export async function devManagedRead(request: Request, env: IDevContentEnv, key: string): Promise<Response> {
  const value = await project(env).readManaged(key, request.headers.get('if-none-match'));
  return new Response(value.body, {
    status: value.status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...(value.etag ? { etag: value.etag } : {}),
      ...(value.target ? { 'x-mosetta-resource-target': JSON.stringify(value.target) } : {}),
    },
  });
}

export async function devPublicPublished(env: IDevContentEnv): Promise<string[]> {
  const keys = await project(env).publicPublished();
  const vw = await detectVirtualWorkbench(env);
  if (!vw) return keys;
  const virtualKey = publishedKey({ pattern: vw.pattern, name: 'workbench', rev: 1 });
  return keys.includes(virtualKey) ? keys : [...keys, virtualKey].sort();
}

export function devManagedList(env: IDevContentEnv, prefix: string) {
  return project(env).listManaged(prefix);
}

export function handleDevContentInfo(
  request: Request,
  env: IDevContentEnv,
  principal: IDevContentPrincipal | null,
  path: string,
): Response | null {
  if (env.DEV_CONTENT_PROFILE !== DEV_CONTENT_PROFILE || !['/__mosetta__/project', '/__mosetta__/scopes', DEV_INFO_PATH].includes(path)) {
    return null;
  }
  if (request.method !== 'GET') return json(405, { error: { code: 'METHOD' } });
  if (path === DEV_INFO_PATH) {
    return json(200, principal && env.DEV_APP_ROOT
      ? { devTools: { createTile: DEV_TILES_PATH, projectRoot: env.DEV_APP_ROOT } }
      : {});
  }
  if (path.endsWith('/scopes')) {
    return json(200, {
      revision: 0,
      create: false,
      scopes: [{ id: 'common', title: 'Common', description: 'The local project scope.', revision: 0, manage: false }],
    });
  }
  return json(200, {
    host: new URL(request.url).host,
    publicOrigin: new URL(request.url).origin,
    workbench: '/workbench',
    pages: [],
    signedIn: principal ? { id: 'local-developer', via: 'local', login: 'Developer' } : null,
    editor: principal !== null,
    may: principal ? [{ projectId: 'dev', permission: '*', scopeId: 'common' }] : [],
    authOrigin: null,
    disabledDistributions: [],
    capabilities: { scopes: '/__mosetta__/scopes', telemetry: '/__mosetta__/telemetry' },
    icon: null,
  });
}

/** Typed local action reads preserve the original server-issued principal inside the same manager. */
export async function devManagedReadFor(
  env: IDevContentEnv,
  principal: IDevContentPrincipal,
  key: string,
  etag: string | null,
  expected?: IContentMutationTarget,
): Promise<Response> {
  const value = await project(env).readManaged(key, etag, principal, expected);
  return new Response(value.body, {
    status: value.status,
    headers: {
      ...(value.etag ? { etag: value.etag } : {}),
      ...(value.target ? { 'x-mosetta-resource-target': JSON.stringify(value.target) } : {}),
    },
  });
}

export async function devManagedListFor(env: IDevContentEnv, principal: IDevContentPrincipal, prefix: string) {
  return (await project(env).listManaged(prefix, principal)).map((one) => ({
    key: one.Key,
    size: one.Size,
    etag: one.ETag,
    target: one.Target,
  }));
}

/** The dev server selects a real WRITE principal; HTTP identity metadata never selects one. */
export async function handleDevSiteIcon(
  request: Request,
  env: IDevContentEnv,
  principal: IDevContentPrincipal | null,
  path: string,
): Promise<Response | null> {
  if (path !== SITE_ICON_COMMAND_PATH) return null;
  try {
    if (!principal) throw new DevContentFailure(403, 'LOCAL_WRITE_PRINCIPAL_REQUIRED');
    if (request.method !== 'POST' || new URL(request.url).search) throw new DevContentFailure(400, 'INVALID_REQUEST');
    if (request.headers.has('cookie') && request.headers.get('origin') !== new URL(request.url).origin) {
      throw new DevContentFailure(403, 'LOCAL_CALLBACK_REFUSED');
    }
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      throw new DevContentFailure(400, 'INVALID_REQUEST');
    }
    const bytes = await readBoundedStream(request.body, 450_000);
    if (bytes === null) throw new DevContentFailure(413, 'TOO_LARGE');
    let input: unknown;
    try {
      input = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    } catch {
      throw new DevContentFailure(400, 'INVALID_REQUEST');
    }
    const ask = siteIconAskOf(input);
    if (!ask) throw new DevContentFailure(400, 'INVALID_REQUEST');
    const reply = await project(env).icon(principal, ask);
    return json(reply.status, reply.body);
  } catch (error) {
    return devContentFailure(error);
  }
}

export function devPreviewTarget(env: IDevContentEnv, principal: IDevContentPrincipal, kind: ContentKind, name: string) {
  return project(env).previewTarget(principal, kind, name);
}
