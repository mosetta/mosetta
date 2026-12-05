import { IdentityError } from '@mosetta/identity';
import type { IContentEntityRecord, IResourceOwnership, SqlContentManifest } from '@mosetta/tenancy';
import { CapabilityError, safeStoreKey, StoreCapabilityCore } from '@mosetta/stores';
import type { ICapabilityGrant, IListedObject, IPutMeta, IStoreCapability } from '@mosetta/stores';
import { parseContentPath } from '@mosetta/content/policy';
import { ENTITY_NAME_RE } from '@mosetta/content';
import type { TContentKind } from '@mosetta/content';
import { MANIFEST_PATH } from '@mosetta/content/manifest';
import { CONFIG_PATH, draftPath, ICON_PATH, iconDataPath, metaPath, PUBLISHED_PREFIX, publishedKey, versionPath } from '@mosetta/content/paths';
import { ROOTS_PATH } from '@mosetta/content/roots';
import { FixedCredentialStoreReadAuthority, available, readBoundedResponseBody } from './resourceReadAuthority';
import type { IResourceReadLease, IResourceStorePrimary } from './resourceReadAuthority';
import { SourcePinnedStoreCapability, publicResourceStoreCapability } from './resourcePinnedStore';
import type { ISourcePinnedStoreAsset, ISourcePinnedStoreAssets } from './resourcePinnedStore';
import { readWorkbenchList } from './resourceWorkbenchList';

export { FixedCredentialStoreReadAuthority, SourcePinnedStoreCapability, publicResourceStoreCapability };
export type { IResourceReadLease, IResourceStorePrimary, ISourcePinnedStoreAsset, ISourcePinnedStoreAssets };

export interface IResourceStoreTarget {
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
}

export interface IScopedListedObject extends IListedObject {
  readonly target: IResourceStoreTarget;
}

const ICON_DATA_RE = /^icons\/([A-Za-z0-9_-]{1,128})\.json$/;
// Virtual files in the invocation-bound content capability, never fetched from object storage.
const WORKBENCH_LIST_RE = /^_workbench\/(pages|prefabs)\.json$/;
const PROJECT_STATIC_KEYS = new Set<string>([CONFIG_PATH, ICON_PATH, ROOTS_PATH, MANIFEST_PATH]);
const missing = (): Response => new Response(null, { status: 404 });
const targetOf = ({ resourceId, incarnation, accessVersion }: IResourceOwnership): IResourceStoreTarget => ({ resourceId, incarnation, accessVersion });
const headerOf = (ownership: IResourceOwnership): string => JSON.stringify(targetOf(ownership)).replace(/[\u007f-\uffff]/g, (letter) => `\\u${letter.charCodeAt(0).toString(16).padStart(4, '0')}`);

type TReadableContentTarget = Extract<NonNullable<ReturnType<typeof parseContentPath>>, { readonly kind: 'meta' | 'draft' | 'version' }>;

function readable(key: string): TReadableContentTarget | null {
  const parsed = parseContentPath(key);
  return parsed && (parsed.kind === 'meta' || parsed.kind === 'draft' || (parsed.kind === 'version' && Number.isSafeInteger(parsed.rev))) ? parsed : null;
}

function synthesizedJson(
  value: unknown,
  computedEtag: string,
  options?: { readonly requestedEtag?: string | null; readonly extraHeaders?: Record<string, string> },
): Response {
  const headers = new Headers({ 'content-type': 'application/json; charset=utf-8', etag: computedEtag, ...options?.extraHeaders });
  if (options?.requestedEtag && options.requestedEtag === computedEtag) return new Response(null, { status: 304, headers });
  return new Response(JSON.stringify(value), { status: 200, headers });
}

/** Action-private content reads over SqlContentManifest + immutable R2 blobs. No generic write path. */
export class ResourceStoreCapability implements IStoreCapability {
  readonly #grant: ICapabilityGrant;

  readonly #authority: FixedCredentialStoreReadAuthority;

  readonly #primary: IResourceStorePrimary;

  readonly #fetchImpl: typeof fetch;

  readonly #manifests: SqlContentManifest;

  constructor(
    ...args: [
      grant: ICapabilityGrant,
      authority: FixedCredentialStoreReadAuthority,
      primary: IResourceStorePrimary,
      fetchImpl: typeof fetch,
      manifests: SqlContentManifest,
    ]
  ) {
    const [grant, authority, primary, fetchImpl, manifests] = args;
    if (grant.provider.store !== 'content' || grant.provider.connector.transport === 'capability') throw new IdentityError('INVALID_CONFIG');
    this.#grant = grant;
    this.#authority = authority;
    this.#primary = primary;
    this.#fetchImpl = fetchImpl.bind(globalThis);
    this.#manifests = manifests;
  }

  private raw(lease: IResourceReadLease): IStoreCapability {
    return new StoreCapabilityCore({ ...this.#grant, mode: 'read' }, async (input, init) => {
      await lease.confirm();
      lease.checkpoint();
      return this.#fetchImpl(input, init);
    });
  }

  private async ownership(kind: TContentKind, name: string): Promise<IResourceOwnership | null> {
    this.#authority.checkpoint();
    const held = await available(() => this.#primary.lookup(this.#authority.projectId, kind, `${kind}/${name}`));
    this.#authority.checkpoint();
    return held?.projectId === this.#authority.projectId && held.kind === kind && held.lookupKey === `${kind}/${name}`
      && held.state === 'live' && held.scopeId !== null ? held : null;
  }

  private async readIconBlob(tag: string, etag?: string | null): Promise<Response> {
    const raw = new StoreCapabilityCore({ ...this.#grant, mode: 'read' }, async (input, init) => {
      this.#authority.checkpoint();
      return this.#fetchImpl(input, init);
    });
    const iconKey = iconDataPath(tag);
    const response = etag === undefined ? await raw.get(iconKey) : await raw.conditionalGet(iconKey, etag);
    const { bytes } = await readBoundedResponseBody(response);
    this.#authority.checkpoint();
    return new Response(bytes, { status: response.status, statusText: response.statusText, headers: response.headers });
  }

  private async getProjectFile(key: string, etag?: string | null): Promise<Response | null> {
    const iconMatch = PROJECT_STATIC_KEYS.has(key) ? null : ICON_DATA_RE.exec(key);
    if (!PROJECT_STATIC_KEYS.has(key) && !iconMatch) return null;
    this.#authority.checkpoint();
    const head = await available(() => this.#manifests.readHead(this.#authority.projectId));
    this.#authority.checkpoint();
    if (!head) return missing();
    if (key === CONFIG_PATH) return synthesizedJson(head.config, `"config-${head.revision}"`, { requestedEtag: etag });
    if (key === ICON_PATH) return head.icon ? synthesizedJson(head.icon, `"icon-${head.icon.tag}"`, { requestedEtag: etag }) : missing();
    if (key === ROOTS_PATH || key === MANIFEST_PATH) {
      const manifest = await available(() => this.#manifests.buildManifest(this.#authority.projectId));
      this.#authority.checkpoint();
      const label = key === ROOTS_PATH ? 'roots' : 'manifest';
      return synthesizedJson(key === ROOTS_PATH ? manifest.roots : manifest, `"${label}-${manifest.revision}"`, { requestedEtag: etag });
    }
    return head.icon && head.icon.tag === iconMatch![1] ? this.readIconBlob(head.icon.tag, etag) : missing();
  }

  private async readAuthorizedTarget(
    target: NonNullable<ReturnType<typeof readable>>,
    ownership: IResourceOwnership,
    etag?: string | null,
  ): Promise<Response> {
    const lease = await this.#authority.read(ownership);
    const entity = await available(() => this.#manifests.readEntityById(this.#authority.projectId, ownership.resourceId));
    if (!entity || entity.deleted || entity.kind !== target.collection || entity.name !== target.name) return missing();
    if (target.kind === 'meta') {
      await lease.confirm();
      lease.checkpoint();
      const metaEtag = `"meta-${ownership.incarnation}-${ownership.accessVersion}-${entity.liveRev ?? 0}-${entity.nextRev}"`;
      return synthesizedJson(entity.meta, metaEtag, { requestedEtag: etag, extraHeaders: { 'x-mosetta-resource-target': headerOf(ownership) } });
    }
    const blobKey = target.kind === 'draft'
      ? entity.drafts.find((draft) => draft.draftId === target.draftId)?.blobKey ?? null
      : entity.versions.find((version) => version.rev === target.rev)?.blobKey ?? null;
    if (!blobKey) return missing();
    const raw = this.raw(lease);
    const response = etag === undefined ? await raw.get(blobKey) : await raw.conditionalGet(blobKey, etag);
    const { bytes } = await readBoundedResponseBody(response);
    await lease.confirm();
    lease.checkpoint();
    const headers = new Headers(response.headers);
    headers.set('x-mosetta-resource-target', headerOf(ownership));
    return new Response(bytes, { status: response.status, statusText: response.statusText, headers });
  }

  private async getThrough(key: string, etag?: string | null): Promise<Response> {
    safeStoreKey(key);
    const listing = WORKBENCH_LIST_RE.exec(key);
    if (listing) return readWorkbenchList(this.#manifests, this.#authority, listing[1] as TContentKind);
    const projectFile = await this.getProjectFile(key, etag);
    if (projectFile !== null) return projectFile;
    const target = readable(key);
    if (!target) return missing();
    const ownership = await this.ownership(target.collection, target.name);
    if (!ownership) return missing();
    try {
      return await this.readAuthorizedTarget(target, ownership, etag);
    } catch (error) {
      if (error instanceof IdentityError && error.code === 'FORBIDDEN') return missing();
      throw error;
    }
  }

  get(key: string): Promise<Response> {
    return this.getThrough(key);
  }

  conditionalGet(key: string, etag: string | null): Promise<Response> {
    return this.getThrough(key, etag);
  }

  private entityKeys(entity: IContentEntityRecord, prefix: string): string[] {
    const keys: string[] = [];
    const meta = metaPath(entity.kind, entity.name);
    if (meta.startsWith(prefix)) keys.push(meta);
    for (const version of entity.versions) {
      const key = versionPath(entity.kind, entity.name, version.rev);
      if (key.startsWith(prefix)) keys.push(key);
    }
    for (const draft of entity.drafts) {
      const key = draftPath(entity.kind, entity.name, draft.draftId);
      if (key.startsWith(prefix)) keys.push(key);
    }
    return keys;
  }

  private async authorizePublishedEntry(entity: IContentEntityRecord): Promise<IScopedListedObject | null> {
    const held = entity.ownership;
    if (entity.deleted || entity.liveRev === null || held.projectId !== this.#authority.projectId
      || held.state !== 'live' || held.scopeId === null) return null;
    const live = entity.versions.find((version) => version.rev === entity.liveRev);
    if (!live?.pattern) return null;
    try {
      const lease = await this.#authority.read(held);
      lease.checkpoint();
      return { key: `${PUBLISHED_PREFIX}${publishedKey({ pattern: live.pattern, name: entity.name, rev: entity.liveRev })}`, size: 0, etag: '', target: targetOf(held) };
    } catch (error) {
      if (!(error instanceof IdentityError && error.code === 'FORBIDDEN')) throw error;
      return null;
    }
  }

  private async listPublished(): Promise<IScopedListedObject[]> {
    this.#authority.checkpoint();
    const entities = await available(() => this.#manifests.listEntities(this.#authority.projectId, 'pages'));
    this.#authority.checkpoint();
    const out: IScopedListedObject[] = [];
    for (let offset = 0; offset < entities.length; offset += 6) {
      const batch = await Promise.allSettled(entities.slice(offset, offset + 6).map((entity) => this.authorizePublishedEntry(entity)));
      for (const outcome of batch) {
        if (outcome.status === 'rejected') throw outcome.reason;
        if (outcome.value) out.push(outcome.value);
      }
    }
    return out.sort((a, b) => a.key.localeCompare(b.key));
  }

  private async authorizeCollectionEntity(entity: IContentEntityRecord, kind: TContentKind, prefix: string): Promise<IScopedListedObject[]> {
    const held = entity.ownership;
    if (entity.deleted || held.projectId !== this.#authority.projectId || held.kind !== kind
      || held.state !== 'live' || held.scopeId === null) return [];
    const matching = this.entityKeys(entity, prefix);
    if (!matching.length) return [];
    try {
      const lease = await this.#authority.read(held);
      lease.checkpoint();
      return matching.map((key) => ({ key, etag: '', size: 0, target: targetOf(held) }));
    } catch (error) {
      if (!(error instanceof IdentityError && error.code === 'FORBIDDEN')) throw error;
      return [];
    }
  }

  private async listCollection(kind: TContentKind, prefix: string): Promise<IScopedListedObject[]> {
    this.#authority.checkpoint();
    const rest = prefix.startsWith(`${kind}/`) ? prefix.slice(kind.length + 1) : '';
    const seg = rest.split('/')[0] ?? '';
    let entities: readonly IContentEntityRecord[];
    if (seg) {
      if (!ENTITY_NAME_RE.test(seg)) return [];
      const one = await available(() => this.#manifests.readEntity(this.#authority.projectId, kind, seg));
      entities = one ? [one] : [];
    } else {
      entities = await available(() => this.#manifests.listEntities(this.#authority.projectId, kind));
    }
    this.#authority.checkpoint();
    const out: IScopedListedObject[] = [];
    for (let offset = 0; offset < entities.length; offset += 6) {
      const batch = await Promise.allSettled(entities.slice(offset, offset + 6).map((entity) => this.authorizeCollectionEntity(entity, kind, prefix)));
      for (const outcome of batch) {
        if (outcome.status === 'rejected') throw outcome.reason;
        out.push(...outcome.value);
      }
    }
    return out;
  }

  async list(prefix: string): Promise<IScopedListedObject[]> {
    safeStoreKey(prefix, { allowEmpty: true, allowTrailingSlash: true });
    if (prefix === PUBLISHED_PREFIX) return this.listPublished();
    const collections: TContentKind[] = prefix === '' ? ['pages', 'prefabs'] : prefix.startsWith('pages/') ? ['pages'] : prefix.startsWith('prefabs/') ? ['prefabs'] : [];
    const result: IScopedListedObject[] = [];
    for (const kind of collections) result.push(...await this.listCollection(kind, prefix));
    return result;
  }

  put(_key: string, _body: string | Uint8Array, _meta?: IPutMeta): Promise<Response> {
    throw new CapabilityError('Managed content writes require a typed Root executor');
  }

  delete(_key: string): Promise<Response> {
    throw new CapabilityError('Managed content writes require a typed Root executor');
  }
}
