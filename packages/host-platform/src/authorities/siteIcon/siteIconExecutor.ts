import { siteIconAskOf } from '@mosetta/content/siteIconMutations';
import type { ISiteIconAsk, ISiteIconPort, ISiteIconResult } from '@mosetta/content/siteIconMutations';
import { iconDataPath } from '@mosetta/content/paths';
import { pictureIcon, siteIconAddress, siteIconPictureOf, SiteIconError, svgIcon } from '@mosetta/content/siteIcon';
import type { TSiteIconPicture } from '@mosetta/content/siteIcon';
import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { IStoreCapability } from '@mosetta/stores';
import { SqlContentManifest } from '@mosetta/tenancy';
import type {
  IResourceAuthorityCheck,
  IResourceMutationIntent,
  IResourceOwnership,
  ISqlDatabase,
  ResourceReservationAuthority,
} from '@mosetta/tenancy';
import { HostPlatformError } from '../../errors';
import type { IRootContentStoreBinding } from '../content/contentExecutor';
import { putImmutableRaw, syncSiteManifest } from '../content/manifestSync';

export const SITE_ICON_KIND = 'site-icon';
export const SITE_ICON_LOOKUP = 'site/icon';

export type TSiteIconCommandCode = 'INVALID_INPUT' | 'CONFLICT' | 'LEGACY_REQUIRED' | 'BAD_PICTURE' | 'NOT_DRAWN';

/** Raised when a site icon command is rejected due to invalid input, bad picture, or drawing failure. */
export class SiteIconCommandError extends HostPlatformError {
  readonly code: TSiteIconCommandCode;

  override readonly status: number;

  constructor(code: TSiteIconCommandCode, status = 409) {
    super({
      appErrorType: `SITE_ICON_${code}`,
      message: 'The site icon could not be changed.',
      status,
      exposure: 'public',
    });
    this.code = code;
    this.status = status;
  }
}

export interface IRootSiteIconBrief {
  readonly name: string;
  readonly about: string | null;
  readonly colors: readonly string[];
  readonly previous: string | null;
}

export interface IRootSiteIconInput {
  readonly database: ISqlDatabase;
  readonly authority: ResourceReservationAuthority;
  readonly binding: IRootContentStoreBinding;
  readonly name: string;
  readonly fetch: typeof fetch;
  /** Root-owned model adapter. Every physical request, including retries, must use the supplied fetch. */
  readonly draw?: (brief: IRootSiteIconBrief, fetchImpl: typeof fetch) => Promise<string | null>;
}

/** Fixed project/Common metadata over lock-free SQLite CAS and immutable icon payloads. */
export class RootSiteIconExecutor implements ISiteIconPort {
  readonly #manifests: SqlContentManifest;

  constructor(private readonly config: IRootSiteIconInput) {
    this.#manifests = new SqlContentManifest(config.database);
  }

  static ask(value: unknown): ISiteIconAsk {
    const ask = siteIconAskOf(value);
    if (!ask) throw new SiteIconCommandError('INVALID_INPUT', 400);
    return ask;
  }

  #checkpoint(check: IResourceAuthorityCheck): void {
    const now = Date.now();
    if (check.proof.expiresAt * 1000 <= now) throw new IdentityError('INVALID_PASS');
    if (check.sourceDeadlineMs <= now || (check.cacheable && check.decisionDeadlineMs <= now)) {
      throw new IdentityError('FORBIDDEN');
    }
  }

  async #authorize(ask: ISiteIconAsk): Promise<IResourceAuthorityCheck> {
    const projectId = this.config.binding.projectId;
    const ownership: IResourceOwnership = {
      projectId,
      resourceId: SITE_ICON_LOOKUP,
      incarnation: SITE_ICON_LOOKUP,
      accessVersion: 1,
      kind: SITE_ICON_KIND,
      lookupKey: SITE_ICON_LOOKUP,
      scopeId: 'common',
      state: 'live',
    };
    const payloadDigest = await ProjectCataloguePolicy.hash(JSON.stringify({ projectId, ask }));
    const intent: IResourceMutationIntent = {
      operationId: crypto.randomUUID(),
      projectId,
      resourceId: SITE_ICON_LOOKUP,
      incarnation: SITE_ICON_LOOKUP,
      accessVersion: 1,
      operation: 'metadata',
      payloadDigest,
      recovery: { payload: '{}' },
    };
    const challenge = { intent, ownership };
    const check = this.config.authority.consume(await this.config.authority.prepare(challenge), challenge);
    if (check.catalogue.sourceKey !== this.config.binding.sourceKey
      || check.catalogue.sourceGeneration !== this.config.binding.sourceGeneration) {
      throw new IdentityError('FORBIDDEN');
    }
    this.#checkpoint(check);
    return check;
  }

  #external(ask: ISiteIconAsk): typeof fetch {
    return async (input, init) => {
      const request = new Request(input, { ...init, redirect: 'manual' });
      await ProjectCataloguePolicy.hash(await request.clone().text());
      await this.#authorize(ask);
      const response = await this.config.fetch(request);
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      if (reader) {
        for (let next = await reader.read(); !next.done; next = await reader.read()) {
          size += next.value.byteLength;
          if (size > 2 * 1024 * 1024) {
            await reader.cancel();
            throw new IdentityError('IDENTITY_UNAVAILABLE');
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
      return new Response([101, 204, 205, 304].includes(response.status) ? null : bytes, {
        status: response.status,
        headers: response.headers,
      });
    };
  }

  async #previousSvg(store: IStoreCapability): Promise<string | null> {
    const head = await this.#manifests.readHead(this.config.binding.projectId);
    if (!head?.icon || head.icon.type !== 'image/svg+xml') return null;
    const response = await store.get(iconDataPath(head.icon.tag));
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    try {
      const parsed = siteIconPictureOf(await response.json());
      return typeof parsed?.body === 'string' ? parsed.body : null;
    } catch {
      // fallback: corrupt previous SVG payload is ignored when redrawing
      return null;
    }
  }

  async #fetchUrlPicture(initialTarget: string, guarded: typeof fetch): Promise<TSiteIconPicture | null> {
    let target = initialTarget;
    for (let redirect = 0; redirect < 5; redirect++) {
      let url: URL;
      try {
        url = new URL(target);
      } catch {
        throw new SiteIconCommandError('BAD_PICTURE', 400);
      }
      if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
        throw new SiteIconCommandError('BAD_PICTURE', 400);
      }
      const response = await guarded(url, { headers: { accept: 'image/*' } });
      if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.has('location')) {
        target = new URL(response.headers.get('location')!, url).href;
        await response.body?.cancel();
        continue;
      }
      if (response.ok) {
        return pictureIcon(new Uint8Array(await response.arrayBuffer()), response.headers.get('content-type') ?? '', target);
      }
      await response.body?.cancel();
      break;
    }
    return null;
  }

  async #picture(ask: ISiteIconAsk, store: IStoreCapability): Promise<TSiteIconPicture> {
    if (ask.svg !== undefined) return svgIcon(ask.svg);
    if (ask.picture) {
      try {
        return pictureIcon(Uint8Array.from(atob(ask.picture.base64), (one) => one.charCodeAt(0)), ask.picture.type);
      } catch (error) {
        if (error instanceof SiteIconError) throw error;
        throw new SiteIconCommandError('BAD_PICTURE', 400);
      }
    }
    const physical = this.#external(ask);
    const preparation: { failure: IdentityError | null } = { failure: null };
    const guarded: typeof fetch = async (input, init) => {
      try {
        return await physical(input, init);
      } catch (error) {
        preparation.failure = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
        throw error;
      }
    };
    if (ask.url) {
      const fetched = await this.#fetchUrlPicture(ask.url, guarded);
      if (fetched) return fetched;
      if (!ask.draw) throw new SiteIconCommandError('BAD_PICTURE', 400);
    }
    if (!ask.draw || !this.config.draw) throw new SiteIconCommandError('NOT_DRAWN', 400);
    const previous = await this.#previousSvg(store);
    let drawn: string | null;
    try {
      drawn = await this.config.draw(
        { name: this.config.name, about: ask.about ?? null, colors: ask.colors ?? [], previous },
        guarded,
      );
    } catch {
      if (preparation.failure) throw preparation.failure;
      throw new SiteIconCommandError('NOT_DRAWN', 503);
    }
    if (!drawn) throw new SiteIconCommandError('NOT_DRAWN', 400);
    return svgIcon(drawn);
  }

  async set(input: ISiteIconAsk): Promise<ISiteIconResult> {
    const ask = RootSiteIconExecutor.ask(input);
    const projectId = this.config.binding.projectId;
    try {
      let check = await this.#authorize(ask);
      const store = this.config.binding.open((_request, _init, send) => {
        this.#checkpoint(check);
        return send();
      });
      const syncStore = this.config.binding.open((_request, _init, send) => send());

      if (ask.remove) {
        const committed = await this.#manifests.removeIcon(check, { projectId, generation: crypto.randomUUID() });
        if (!committed.ok) throw new IdentityError('FORBIDDEN');
        await syncSiteManifest(syncStore, this.#manifests, projectId, committed.revision);
        return { icon: null };
      }

      const picture = await this.#picture(ask, store);
      if (ask.url || ask.draw) check = await this.#authorize(ask);
      const words = 'svg' in picture ? picture.svg : picture.base64;
      const tag = (await ProjectCataloguePolicy.hash(picture.type + '\n' + words)).slice(0, 12);
      await putImmutableRaw(store, iconDataPath(tag), JSON.stringify(picture));

      const committed = await this.#manifests.setIcon(check, {
        projectId, tag, type: picture.type, generation: crypto.randomUUID(),
      });
      if (!committed.ok) throw new IdentityError('FORBIDDEN');
      await syncSiteManifest(syncStore, this.#manifests, projectId, committed.revision);
      return { icon: siteIconAddress(tag) };
    } catch (error) {
      if (error instanceof SiteIconError) throw new SiteIconCommandError('BAD_PICTURE', 400);
      throw error;
    }
  }
}
