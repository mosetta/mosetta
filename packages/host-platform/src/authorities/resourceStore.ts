import { AccessPassPolicy, IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import { AccessPolicy } from '@mosetta/identity/authorization';
import type { AccessPassVerifier, CurrentIdentity, CurrentProjectAccess, IAccessProof, IProjectMutationAccess } from '@mosetta/identity';
import type { IResourceAuthorityCheck, IResourceOwnership } from '@mosetta/tenancy';
import { CapabilityError, ConnectorHandle, safeStoreKey, StoreCapabilityCore, tileHostOf } from '@mosetta/stores';
import type { ICapabilityGrant, IListedObject, IPutMeta, IStoreCapability, IStoreConnector } from '@mosetta/stores';
import { PublishedContentCapability } from '@mosetta/content/publishedCapability';
import { PreviewContentCapability } from '@mosetta/content/previewCapability';
import { parseContentPath } from '@mosetta/content/policy';
import type { ContentKind } from '@mosetta/content';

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

  private constructor(readonly projectId: string, token: string, private readonly verifier: AccessPassVerifier,
    private readonly current: Pick<CurrentProjectAccess, 'readForMutation'>, private readonly primary: IResourceStorePrimary,
    private readonly proof: IAccessProof, private readonly original: IProjectMutationAccess, private readonly family: Pick<CurrentIdentity, 'read'>) {
    this.#token = token;
  }

  /** Eager invocation binding fixes the original bounded window before any module storage call. */
  static async bind(projectId: string, token: string, verifier: AccessPassVerifier,
    current: Pick<CurrentProjectAccess, 'readForMutation'>, primary: IResourceStorePrimary, family: Pick<CurrentIdentity, 'read'>): Promise<FixedCredentialStoreReadAuthority> {
    const proof = await available(() => verifier.verify(token));
    const original = await available(() => current.readForMutation(proof, projectId));
    const authority = new FixedCredentialStoreReadAuthority(projectId, token, verifier, current, primary, proof, original, family);
    authority.checkpoint();
    return authority;
  }

  /** Restore a Root-created window; every operation repeats fresh family and primary SQL fences. */
  static async resume(projectId: string, token: string, verifier: AccessPassVerifier,
    current: Pick<CurrentProjectAccess, 'readForMutation'>, primary: IResourceStorePrimary,
    original: IProjectMutationAccess, family: Pick<CurrentIdentity, 'read'>): Promise<FixedCredentialStoreReadAuthority> {
    const proof = await available(() => verifier.verify(token));
    if (original.current.projectId !== projectId || original.current.personId !== proof.personId
      || original.current.sessionId !== proof.sessionId || original.current.tokenId !== proof.tokenId
      || original.current.kind !== proof.kind) throw new IdentityError('INVALID_PASS');
    const held = new FixedCredentialStoreReadAuthority(projectId, token, verifier, current, primary, proof, original, family);
    held.checkpoint(); return held;
  }

  checkpoint(): void {
    if (this.proof.expiresAt * 1000 <= Date.now()) throw new IdentityError('INVALID_PASS');
    if (this.original.sourceExpiresAtMs <= Date.now() || this.original.current.cacheable && this.original.current.expiresAtMs <= Date.now()) throw new IdentityError('IDENTITY_UNAVAILABLE');
  }

  async read(ownership: IResourceOwnership): Promise<IResourceReadLease> {
    const held = Object.freeze({ ...ownership });
    let latest: IResourceAuthorityCheck | null = null;
    const checkpoint = () => {
      this.checkpoint();
      if (latest && (latest.sourceDeadlineMs <= Date.now() || latest.cacheable && latest.decisionDeadlineMs <= Date.now())) throw new IdentityError('IDENTITY_UNAVAILABLE');
    };
    const confirm = async () => {
      try {
        checkpoint();
        const proof = await this.verifier.verify(this.#token);
        checkpoint();
        if (JSON.stringify(proof) !== JSON.stringify(this.proof)) throw new IdentityError('INVALID_PASS');
        if (held.projectId !== this.projectId || held.state !== 'live' || held.scopeId === null || held.activeOperationId !== null
        || !AccessPassPolicy.text(held.resourceId, 512) || !AccessPassPolicy.text(held.incarnation, 512)
        || !Number.isSafeInteger(held.accessVersion) || held.accessVersion < 1) throw new IdentityError('FORBIDDEN');
        const result = this.original.current.cacheable ? this.original : await this.current.readForMutation(proof, this.projectId);
        checkpoint();
        if (JSON.stringify(result.catalogue) !== JSON.stringify(this.original.catalogue)
        || !new AccessPolicy(this.projectId, result.current.scopeIds).can(result.current, 'content.read', held.scopeId)) {
          if (this.original.current.cacheable) {
            await this.family.read(proof); checkpoint();
          }
          throw new IdentityError('FORBIDDEN');
        }
        latest = { proof, catalogue: result.catalogue, accessRevision: result.current.accessRevision, checkedAtMs: result.current.checkedAtMs,
          cacheable: result.current.cacheable, decisionDeadlineMs: result.current.expiresAtMs,
          sourceDeadlineMs: Math.min(result.sourceExpiresAtMs, this.original.sourceExpiresAtMs),
          ceilingDigest: await ProjectCataloguePolicy.hash(JSON.stringify(result.current.may)) };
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

const missing = () => new Response(null, { status: 404 });
const targetOf = ({ resourceId, incarnation, accessVersion }: IResourceOwnership): IResourceStoreTarget => ({ resourceId, incarnation, accessVersion });
const headerOf = (ownership: IResourceOwnership): string => JSON.stringify(targetOf(ownership)).replace(/[\u007f-\uffff]/g, (letter) => `\\u${letter.charCodeAt(0).toString(16).padStart(4, '0')}`);

function readable(key: string) {
  const parsed = parseContentPath(key);
  return parsed && (parsed.kind === 'meta' || parsed.kind === 'draft' || parsed.kind === 'version' && Number.isSafeInteger(parsed.rev)) ? parsed : null;
}

/** Action-private content has no generic write path, including for a first-party/Owner module. */
export class ResourceStoreCapability implements IStoreCapability {
  readonly #grant: ICapabilityGrant;

  readonly #authority: FixedCredentialStoreReadAuthority;

  readonly #primary: IResourceStorePrimary;

  readonly #fetchImpl: typeof fetch;

  constructor(grant: ICapabilityGrant, authority: FixedCredentialStoreReadAuthority,
    primary: IResourceStorePrimary, fetchImpl: typeof fetch) {
    if (grant.provider.store !== 'content' || grant.provider.connector.transport === 'capability') throw new IdentityError('INVALID_CONFIG');
    this.#grant = grant; this.#authority = authority; this.#primary = primary; this.#fetchImpl = fetchImpl.bind(globalThis);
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
    const held = await available(() => this.#primary.lookup(this.#authority.projectId, kind, kind + '/' + name));
    this.#authority.checkpoint();
    return held?.projectId === this.#authority.projectId && held.kind === kind && held.lookupKey === kind + '/' + name
      && held.state === 'live' && held.scopeId !== null && held.activeOperationId === null ? held : null;
  }

  private async getThrough(key: string, etag?: string | null): Promise<Response> {
    safeStoreKey(key);
    const target = readable(key);
    if (!target) return missing();
    const ownership = await this.ownership(target.collection, target.name);
    if (!ownership) return missing();
    try {
      const lease = await this.#authority.read(ownership);
      const raw = this.raw(lease);
      const response = etag === undefined ? await raw.get(key) : await raw.conditionalGet(key, etag);
      // No body crosses the native boundary until its original ownership still holds after R2.
      // A delayed GET may otherwise observe a different incarnation recreated under this key.
      const reader = response.body?.getReader(); const chunks: Uint8Array[] = []; let size = 0;
      if (reader) for (let next = await reader.read(); !next.done; next = await reader.read()) {
        size += next.value.byteLength;
        if (size > 16 * 1024 * 1024) {
          await reader.cancel(); throw new IdentityError('IDENTITY_UNAVAILABLE');
        }
        chunks.push(next.value);
      }
      await lease.confirm(); lease.checkpoint();
      const bytes = new Uint8Array(size); let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset); offset += chunk.byteLength;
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

  async list(prefix: string): Promise<IScopedListedObject[]> {
    safeStoreKey(prefix, { allowEmpty: true, allowTrailingSlash: true });
    const collections: ContentKind[] = prefix === '' ? ['pages', 'prefabs'] : prefix.startsWith('pages/') ? ['pages'] : prefix.startsWith('prefabs/') ? ['prefabs'] : [];
    const result: IScopedListedObject[] = [];
    for (const kind of collections) {
      this.#authority.checkpoint();
      const ownerships = await available(() => this.#primary.list(this.#authority.projectId, kind));
      this.#authority.checkpoint();
      for (let offset = 0; offset < ownerships.length; offset += 6) {
        const batch = await Promise.allSettled(ownerships.slice(offset, offset + 6).map(async (initial) => {
          const entity = parseContentPath(initial.lookupKey);
          if (entity?.kind !== 'entity' || entity.collection !== kind || initial.projectId !== this.#authority.projectId
            || initial.kind !== kind || initial.state !== 'live' || initial.scopeId === null) return [];
          const entityPrefix = initial.lookupKey + '/';
          if (prefix && !entityPrefix.startsWith(prefix) && !prefix.startsWith(entityPrefix)) return [];
          const asked = prefix.length > entityPrefix.length ? prefix : entityPrefix;
          if (![entityPrefix, entityPrefix + 'drafts/', entityPrefix + 'versions/'].includes(asked) && readable(asked) === null) return [];
          let held = initial;
          if (held.activeOperationId !== null) {
            // A short-lived operation (such as media.share on canvas preview open) may briefly hold
            // activeOperationId; wait boundedly for it to finish instead of hiding a live page.
            for (const delayMs of [150, 300, 450]) {
              await new Promise((resolve) => setTimeout(resolve, delayMs));
              this.#authority.checkpoint();
              const next = await available(() => this.#primary.lookup(this.#authority.projectId, kind, initial.lookupKey));
              this.#authority.checkpoint();
              if (!next || next.projectId !== this.#authority.projectId || next.kind !== kind || next.state !== 'live' || next.scopeId === null) return [];
              held = next;
              if (held.activeOperationId === null) break;
            }
            if (held.activeOperationId !== null) return [];
          }
          try {
            const lease = await this.#authority.read(held);
            const entries = await this.raw(lease).list(asked);
            await lease.confirm(); lease.checkpoint();
            const visible = entries.filter((entry) => {
              const key = readable(entry.key);
              return key && key.collection === kind && key.name === entity.name && entry.key.startsWith(asked);
            });
            return visible.map((entry) => ({ key: entry.key, etag: entry.etag, size: entry.size, target: targetOf(held) }));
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
    this.#grant = grant; this.#assets = assets; this.#fetchImpl = fetchImpl.bind(globalThis);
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
      await lease.confirm(); lease.checkpoint(); return this.#fetchImpl(input, init);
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
