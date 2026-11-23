import { AccessPassPolicy, IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import { AccessPolicy } from '@mosetta/identity/authorization';
import type { AccessPassVerifier, CurrentIdentity, CurrentProjectAccess, IAccessProof, IProjectMutationAccess } from '@mosetta/identity';
import { SqlContentManifest } from '@mosetta/tenancy';
import type { IContentEntityRecord, IResourceAuthorityCheck, IResourceOwnership } from '@mosetta/tenancy';
import { CapabilityError, ConnectorHandle, safeStoreKey, StoreCapabilityCore, tileHostOf } from '@mosetta/stores';
import type { ICapabilityGrant, IListedObject, IPutMeta, IStoreCapability, IStoreConnector } from '@mosetta/stores';
import { PublishedContentCapability } from '@mosetta/content/publishedCapability';
import { PreviewContentCapability } from '@mosetta/content/previewCapability';
import { parseContentPath } from '@mosetta/content/policy';
import { ENTITY_NAME_RE } from '@mosetta/content';
import type { ContentKind } from '@mosetta/content';
import { MANIFEST_PATH } from '@mosetta/content/manifest';
import { CONFIG_PATH, draftPath, ICON_PATH, iconDataPath, metaPath, PUBLISHED_PREFIX, publishedKey, versionPath } from '@mosetta/content/paths';
import { ROOTS_PATH } from '@mosetta/content/roots';

export interface IResourceReadLease {
  /** Fresh current/family and primary ownership confirmation; never a module-supplied boolean. */
  confirm(): Promise<void>;
  /** Synchronous original/fresh deadline check after the final await and before physical fetch. */
  checkpoint(): void;
}

export interface IResourceStorePrimary {
  lookup(projectId: string, kind: string, lookupKey: string): Promise<IResourceOwnership | null>;
  list(projectId: string, kind: string): Promise<readonly IResourceOwnership[]>;
  confirm(ownership: IResourceOwnership, check: IResourceAuthorityCheck): Promise<boolean>;
}

async function available<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
  }
}

/** Construct in Root with the original selected bearer, never from request/body identity JSON. */
export class FixedCredentialStoreReadAuthority {
  readonly #token: string;

  private constructor(
    readonly projectId: string,
    token: string,
    private readonly verifier: AccessPassVerifier,
    private readonly current: Pick<CurrentProjectAccess, 'readForMutation'>,
    private readonly primary: IResourceStorePrimary,
    private readonly proof: IAccessProof,
    private readonly original: IProjectMutationAccess,
    private readonly family: Pick<CurrentIdentity, 'read'>,
  ) {
    this.#token = token;
  }

  /** Eager invocation binding fixes the original bounded window before any module storage call. */
  static async bind(
    projectId: string,
    token: string,
    verifier: AccessPassVerifier,
    current: Pick<CurrentProjectAccess, 'readForMutation'>,
    primary: IResourceStorePrimary,
    family: Pick<CurrentIdentity, 'read'>,
  ): Promise<FixedCredentialStoreReadAuthority> {
    const proof = await available(() => verifier.verify(token));
    const original = await available(() => current.readForMutation(proof, projectId));
    const authority = new FixedCredentialStoreReadAuthority(projectId, token, verifier, current, primary, proof, original, family);
    authority.checkpoint();
    return authority;
  }

  /** Restore a Root-created window; every operation repeats fresh family and primary SQL fences. */
  static async resume(
    projectId: string,
    token: string,
    verifier: AccessPassVerifier,
    current: Pick<CurrentProjectAccess, 'readForMutation'>,
    primary: IResourceStorePrimary,
    original: IProjectMutationAccess,
    family: Pick<CurrentIdentity, 'read'>,
  ): Promise<FixedCredentialStoreReadAuthority> {
    const proof = await available(() => verifier.verify(token));
    if (original.current.projectId !== projectId || original.current.personId !== proof.personId
      || original.current.sessionId !== proof.sessionId || original.current.tokenId !== proof.tokenId
      || original.current.kind !== proof.kind) throw new IdentityError('INVALID_PASS');
    const held = new FixedCredentialStoreReadAuthority(projectId, token, verifier, current, primary, proof, original, family);
    held.checkpoint();
    return held;
  }

  checkpoint(): void {
    if (this.proof.expiresAt * 1000 <= Date.now()) throw new IdentityError('INVALID_PASS');
    if (this.original.sourceExpiresAtMs <= Date.now() || (this.original.current.cacheable && this.original.current.expiresAtMs <= Date.now())) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async read(ownership: IResourceOwnership): Promise<IResourceReadLease> {
    const held = Object.freeze({ ...ownership });
    let latest: IResourceAuthorityCheck | null = null;
    const checkpoint = () => {
      this.checkpoint();
      if (latest && (latest.sourceDeadlineMs <= Date.now() || (latest.cacheable && latest.decisionDeadlineMs <= Date.now()))) {
        throw new IdentityError('IDENTITY_UNAVAILABLE');
      }
    };
    const confirm = async () => {
      try {
        checkpoint();
        const proof = await this.verifier.verify(this.#token);
        checkpoint();
        if (JSON.stringify(proof) !== JSON.stringify(this.proof)) throw new IdentityError('INVALID_PASS');
        if (held.projectId !== this.projectId || held.state !== 'live' || held.scopeId === null
          || !AccessPassPolicy.text(held.resourceId, 512) || !AccessPassPolicy.text(held.incarnation, 512)
          || !Number.isSafeInteger(held.accessVersion) || held.accessVersion < 1) throw new IdentityError('FORBIDDEN');
        const result = this.original.current.cacheable ? this.original : await this.current.readForMutation(proof, this.projectId);
        checkpoint();
        if (JSON.stringify(result.catalogue) !== JSON.stringify(this.original.catalogue)
          || !new AccessPolicy(this.projectId, result.current.scopeIds).can(result.current, 'content.read', held.scopeId)) {
          if (this.original.current.cacheable) {
            await this.family.read(proof);
            checkpoint();
          }
          throw new IdentityError('FORBIDDEN');
        }
        latest = {
          proof,
          catalogue: result.catalogue,
          accessRevision: result.current.accessRevision,
          checkedAtMs: result.current.checkedAtMs,
          cacheable: result.current.cacheable,
          decisionDeadlineMs: result.current.expiresAtMs,
          sourceDeadlineMs: Math.min(result.sourceExpiresAtMs, this.original.sourceExpiresAtMs),
          ceilingDigest: await ProjectCataloguePolicy.hash(JSON.stringify(result.current.may)),
        };
        checkpoint();
        let allowed: boolean;
        if (this.original.current.cacheable) {
          // Start family first and await both read-only fences before any physical I/O.
          const [family, primary] = await Promise.allSettled([this.family.read(proof), this.primary.confirm(held, latest)]);
          if (family.status === 'rejected') throw family.reason;
          if (primary.status === 'rejected') throw primary.reason;
          allowed = primary.value;
        } else {
          allowed = await this.primary.confirm(held, latest);
        }
        // A successful SQL reply can arrive after its positive decision/pass/source deadline.
        checkpoint();
        if (!allowed) throw new IdentityError('FORBIDDEN');
      } catch (error) {
        throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
      }
    };
    await confirm();
    return { confirm, checkpoint };
  }
}

export interface IResourceStoreTarget {
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
}

export interface IScopedListedObject extends IListedObject {
  readonly target: IResourceStoreTarget;
}

const ICON_DATA_RE = /^icons\/([A-Za-z0-9_-]{1,128})\.json$/;
const missing = () => new Response(null, { status: 404 });
const targetOf = ({ resourceId, incarnation, accessVersion }: IResourceOwnership): IResourceStoreTarget => ({ resourceId, incarnation, accessVersion });
const headerOf = (ownership: IResourceOwnership): string => JSON.stringify(targetOf(ownership)).replace(/[\u007f-\uffff]/g, (letter) => `\\u${letter.charCodeAt(0).toString(16).padStart(4, '0')}`);

function readable(key: string) {
  const parsed = parseContentPath(key);
  return parsed && (parsed.kind === 'meta' || parsed.kind === 'draft' || (parsed.kind === 'version' && Number.isSafeInteger(parsed.rev))) ? parsed : null;
}

function synthesizedJson(value: unknown, computedEtag: string, requestedEtag?: string | null, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers({ 'content-type': 'application/json; charset=utf-8', etag: computedEtag, ...extraHeaders });
  if (requestedEtag && requestedEtag === computedEtag) {
    return new Response(null, { status: 304, headers });
  }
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
    grant: ICapabilityGrant,
    authority: FixedCredentialStoreReadAuthority,
    primary: IResourceStorePrimary,
    fetchImpl: typeof fetch,
    manifests: SqlContentManifest,
  ) {
    if (grant.provider.store !== 'content' || grant.provider.connector.transport === 'capability') throw new IdentityError('INVALID_CONFIG');
    this.#grant = grant;
    this.#authority = authority;
    this.#primary = primary;
    this.#fetchImpl = fetchImpl.bind(globalThis);
    this.#manifests = manifests;
  }

  private raw(lease: IResourceReadLease): IStoreCapability {
    return new StoreCapabilityCore({ ...this.#grant, mode: 'read' }, async (input, init) => {
      // StoreCapabilityCore has already completed any asynchronous S3 signing at this point.
      await lease.confirm();
      lease.checkpoint();
      return this.#fetchImpl(input, init);
    });
  }

  private async ownership(kind: ContentKind, name: string): Promise<IResourceOwnership | null> {
    this.#authority.checkpoint();
    const held = await available(() => this.#primary.lookup(this.#authority.projectId, kind, `${kind}/${name}`));
    this.#authority.checkpoint();
    return held?.projectId === this.#authority.projectId && held.kind === kind && held.lookupKey === `${kind}/${name}`
      && held.state === 'live' && held.scopeId !== null ? held : null;
  }

  private async getProjectFile(key: string, etag?: string | null): Promise<Response | null> {
    if (key !== CONFIG_PATH && key !== ICON_PATH && key !== ROOTS_PATH && key !== MANIFEST_PATH && !ICON_DATA_RE.test(key)) {
      return null;
    }
    this.#authority.checkpoint();
    const head = await available(() => this.#manifests.readHead(this.#authority.projectId));
    this.#authority.checkpoint();
    if (!head) return missing();
    if (key === CONFIG_PATH) {
      return synthesizedJson(head.config, `"config-${head.revision}"`, etag);
    }
    if (key === ICON_PATH) {
      if (!head.icon) return missing();
      return synthesizedJson(head.icon, `"icon-${head.icon.tag}"`, etag);
    }
    if (key === ROOTS_PATH) {
      const manifest = await available(() => this.#manifests.buildManifest(this.#authority.projectId));
      this.#authority.checkpoint();
      return synthesizedJson(manifest.roots, `"roots-${manifest.revision}"`, etag);
    }
    if (key === MANIFEST_PATH) {
      const manifest = await available(() => this.#manifests.buildManifest(this.#authority.projectId));
      this.#authority.checkpoint();
      return synthesizedJson(manifest, `"manifest-${manifest.revision}"`, etag);
    }
    const iconMatch = ICON_DATA_RE.exec(key);
    if (!iconMatch || !head.icon || head.icon.tag !== iconMatch[1]) return missing();
    const raw = new StoreCapabilityCore({ ...this.#grant, mode: 'read' }, async (input, init) => {
      this.#authority.checkpoint();
      return this.#fetchImpl(input, init);
    });
    const iconKey = iconDataPath(head.icon.tag);
    const response = etag === undefined ? await raw.get(iconKey) : await raw.conditionalGet(iconKey, etag);
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) {
      for (let next = await reader.read(); !next.done; next = await reader.read()) {
        size += next.value.byteLength;
        if (size > 16 * 1024 * 1024) {
          await reader.cancel();
          throw new IdentityError('IDENTITY_UNAVAILABLE');
        }
        chunks.push(next.value);
      }
    }
    this.#authority.checkpoint();
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new Response(reader ? bytes : null, { status: response.status, statusText: response.statusText, headers: response.headers });
  }

  private async getThrough(key: string, etag?: string | null): Promise<Response> {
    safeStoreKey(key);
    const projectFile = await this.getProjectFile(key, etag);
    if (projectFile !== null) return projectFile;

    const target = readable(key);
    if (!target) return missing();
    const ownership = await this.ownership(target.collection, target.name);
    if (!ownership) return missing();
    try {
      const lease = await this.#authority.read(ownership);
      const entity = await available(() => this.#manifests.readEntityById(this.#authority.projectId, ownership.resourceId));
      if (!entity || entity.deleted || entity.kind !== target.collection || entity.name !== target.name) {
        return missing();
      }
      if (target.kind === 'meta') {
        await lease.confirm();
        lease.checkpoint();
        const metaEtag = `"meta-${ownership.incarnation}-${ownership.accessVersion}-${entity.liveRev ?? 0}-${entity.nextRev}"`;
        return synthesizedJson(entity.meta, metaEtag, etag, { 'x-mosetta-resource-target': headerOf(ownership) });
      }
      const blobKey = target.kind === 'draft'
        ? entity.drafts.find((draft) => draft.draftId === target.draftId)?.blobKey ?? null
        : entity.versions.find((version) => version.rev === target.rev)?.blobKey ?? null;
      if (!blobKey) return missing();

      const raw = this.raw(lease);
      const response = etag === undefined ? await raw.get(blobKey) : await raw.conditionalGet(blobKey, etag);
      // No body crosses the native boundary until its original ownership still holds after R2.
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      if (reader) {
        for (let next = await reader.read(); !next.done; next = await reader.read()) {
          size += next.value.byteLength;
          if (size > 16 * 1024 * 1024) {
            await reader.cancel();
            throw new IdentityError('IDENTITY_UNAVAILABLE');
          }
          chunks.push(next.value);
        }
      }
      await lease.confirm();
      lease.checkpoint();
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const headers = new Headers(response.headers);
      headers.set('x-mosetta-resource-target', headerOf(ownership));
      return new Response(reader ? bytes : null, { status: response.status, statusText: response.statusText, headers });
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

  async list(prefix: string): Promise<IScopedListedObject[]> {
    safeStoreKey(prefix, { allowEmpty: true, allowTrailingSlash: true });
    if (prefix === PUBLISHED_PREFIX) {
      this.#authority.checkpoint();
      const entities = await available(() => this.#manifests.listEntities(this.#authority.projectId, 'pages'));
      this.#authority.checkpoint();
      const out: IScopedListedObject[] = [];
      for (let offset = 0; offset < entities.length; offset += 6) {
        const batch = await Promise.allSettled(entities.slice(offset, offset + 6).map(async (entity) => {
          const held = entity.ownership;
          if (entity.deleted || entity.liveRev === null || held.projectId !== this.#authority.projectId
            || held.state !== 'live' || held.scopeId === null) return null;
          const live = entity.versions.find((version) => version.rev === entity.liveRev);
          if (!live?.pattern) return null;
          try {
            const lease = await this.#authority.read(held);
            lease.checkpoint();
            return {
              key: `${PUBLISHED_PREFIX}${publishedKey({ pattern: live.pattern, name: entity.name, rev: entity.liveRev })}`,
              size: 0,
              etag: '',
              target: targetOf(held),
            };
          } catch (error) {
            if (!(error instanceof IdentityError && error.code === 'FORBIDDEN')) throw error;
            return null;
          }
        }));
        for (const outcome of batch) {
          if (outcome.status === 'rejected') throw outcome.reason;
          if (outcome.value) out.push(outcome.value);
        }
      }
      return out.sort((a, b) => a.key.localeCompare(b.key));
    }

    const collections: ContentKind[] = prefix === '' ? ['pages', 'prefabs'] : prefix.startsWith('pages/') ? ['pages'] : prefix.startsWith('prefabs/') ? ['prefabs'] : [];
    const result: IScopedListedObject[] = [];
    for (const kind of collections) {
      this.#authority.checkpoint();
      const rest = prefix.startsWith(`${kind}/`) ? prefix.slice(kind.length + 1) : '';
      const seg = rest.split('/')[0] ?? '';
      let entities: readonly IContentEntityRecord[];
      if (seg) {
        if (!ENTITY_NAME_RE.test(seg)) continue;
        const one = await available(() => this.#manifests.readEntity(this.#authority.projectId, kind, seg));
        entities = one ? [one] : [];
      } else {
        entities = await available(() => this.#manifests.listEntities(this.#authority.projectId, kind));
      }
      this.#authority.checkpoint();

      for (let offset = 0; offset < entities.length; offset += 6) {
        const batch = await Promise.allSettled(entities.slice(offset, offset + 6).map(async (entity) => {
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
        }));
        for (const outcome of batch) {
          if (outcome.status === 'rejected') throw outcome.reason;
          result.push(...outcome.value);
        }
      }
    }
    return result;
  }

  put(_key: string, _body: string | Uint8Array, _meta?: IPutMeta): Promise<Response> {
    throw new CapabilityError('Managed content writes require a typed Root executor');
  }

  delete(_key: string): Promise<Response> {
    throw new CapabilityError('Managed content writes require a typed Root executor');
  }
}

export interface ISourcePinnedStoreAsset {
  readonly providerKey: string;
  readonly store: 'public-code' | 'private-code';
  readonly key: string;
  readonly sourceUrl: string;
  readonly integrity: string;
}

/** Root source/materialization policy only. A JSON list without the private source lease is not authority. */
export interface ISourcePinnedStoreAssets {
  readonly entries: readonly ISourcePinnedStoreAsset[];
  admit(asset: ISourcePinnedStoreAsset, provider: IStoreConnector): Promise<IResourceReadLease>;
}

/** Code stores expose only individually declared immutable assets, never working sources or writes. */
export class SourcePinnedStoreCapability implements IStoreCapability {
  readonly #grant: ICapabilityGrant;

  readonly #assets: ISourcePinnedStoreAssets | null;

  readonly #fetchImpl: typeof fetch;

  constructor(grant: ICapabilityGrant, assets: ISourcePinnedStoreAssets | null, fetchImpl: typeof fetch) {
    if (!['public-code', 'private-code'].includes(grant.provider.store) || grant.provider.connector.transport === 'capability') throw new IdentityError('INVALID_CONFIG');
    this.#grant = grant;
    this.#assets = assets;
    this.#fetchImpl = fetchImpl.bind(globalThis);
  }

  async get(key: string): Promise<Response> {
    safeStoreKey(key);
    const sourceUrl = new ConnectorHandle(this.#grant.provider, this.#fetchImpl).urlFor(key);
    const pin = key.startsWith('modules/') ? this.#assets?.entries.find((one) => one.key === key
      && one.providerKey === tileHostOf(this.#grant.provider) && one.store === this.#grant.provider.store && one.sourceUrl === sourceUrl
      && /^sha256-[A-Za-z0-9+/]{43}=$/.test(one.integrity)) : null;
    if (!pin || !this.#assets) return missing();
    const lease = await this.#assets.admit(Object.freeze({ ...pin }), this.#grant.provider);
    const raw = new StoreCapabilityCore({ ...this.#grant, mode: 'read' }, async (input, init) => {
      await lease.confirm();
      lease.checkpoint();
      return this.#fetchImpl(input, init);
    });
    const response = await raw.get(key);
    if (!response.ok) return response;
    const bytes = await response.arrayBuffer();
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const actual = 'sha256-' + btoa(String.fromCharCode(...digest));
    if (actual !== pin.integrity) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return new Response(bytes, response);
  }

  conditionalGet(key: string, _etag: string | null): Promise<Response> {
    return this.get(key);
  }

  list(_prefix: string): Promise<IListedObject[]> {
    return Promise.resolve([]);
  }

  put(_key: string, _body: string | Uint8Array, _meta?: IPutMeta): Promise<Response> {
    throw new CapabilityError('Code changes require the code API');
  }

  delete(_key: string): Promise<Response> {
    throw new CapabilityError('Code changes require the code API');
  }
}

/** Public projections keep their existing identity-free path. Invoke private builders only for actions. */
export function publicResourceStoreCapability(grant: ICapabilityGrant, view: 'public' | 'preview', fetchImpl: typeof fetch, previewKey?: string): IStoreCapability {
  if (grant.provider.store !== 'content') throw new IdentityError('INVALID_CONFIG');
  const raw = new StoreCapabilityCore({ ...grant, mode: 'read' }, fetchImpl);
  return !grant.published && view === 'preview' && previewKey ? new PreviewContentCapability(raw, previewKey) : new PublishedContentCapability(raw);
}
