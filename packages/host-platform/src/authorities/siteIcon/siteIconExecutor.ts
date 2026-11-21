import { siteIconAskOf } from '@mosetta/content/siteIconMutations';
import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import { ICON_PATH, GENERATION_PATH, iconDataPath } from '@mosetta/content/paths';
import { pictureIcon, svgIcon, siteIconAddress, siteIconPointerOf, siteIconPictureOf, SiteIconError } from '@mosetta/content/siteIcon';
import type { TSiteIconPicture } from '@mosetta/content/siteIcon';
import type { ISiteIconAsk, ISiteIconResult, ISiteIconPort } from '@mosetta/content/siteIconMutations';
import { SqlResourceOwnership, SqlResourceReservations, SqlResourceExecution, SqlResourceInitializations } from '@mosetta/tenancy';
import type { ISqlDatabase, IResourceMutation, IResourceOwnership, ResourceReservationAuthority } from '@mosetta/tenancy';
import type { IRootContentStoreBinding } from '../content/contentExecutor';
import { ContentExecutionIo } from '../content/contentIo';
import { ContentPlanningTransport, contentRequestDigest } from '../content/contentPlanning';
import type { IContentWritePlan } from '../content/contentPlanning';

export const SITE_ICON_KIND = 'site-icon';
export const SITE_ICON_LOOKUP = 'site/icon';
export class SiteIconCommandError extends Error {
  constructor(readonly code: 'INVALID_INPUT' | 'CONFLICT' | 'LEGACY_REQUIRED' | 'BAD_PICTURE' | 'NOT_DRAWN', readonly status = 409) {
    super('The site icon could not be changed.');
  }
}
export interface IRootSiteIconBrief { readonly name: string; readonly about: string | null; readonly colors: readonly string[]; readonly previous: string | null }
export interface IRootSiteIconInput {
  readonly database: ISqlDatabase;
  readonly authority: ResourceReservationAuthority;
  readonly binding: IRootContentStoreBinding;
  readonly name: string;
  readonly fetch: typeof fetch;
  /** Root-owned model adapter. Every physical request, including retries, must use the supplied fetch. */
  readonly draw?: (brief: IRootSiteIconBrief, fetchImpl: typeof fetch) => Promise<string | null>;
  /** Lazy self-healing hook invoked on reservation conflict to settle stale locks before failing. */
  readonly reconcileStale?: () => Promise<number>;
}

/** Fixed project/Common metadata only. This capability never exposes ownership, claims, SQL or raw bytes. */
export class RootSiteIconExecutor implements ISiteIconPort {
  readonly #ownership: SqlResourceOwnership;

  readonly #reservations: SqlResourceReservations;

  readonly #execution: SqlResourceExecution;

  readonly #initializations: SqlResourceInitializations;

  constructor(private readonly config: IRootSiteIconInput) {
    this.#ownership = new SqlResourceOwnership(config.database);
    this.#reservations = new SqlResourceReservations(config.database, config.authority);
    this.#execution = new SqlResourceExecution(config.database, config.authority);
    this.#initializations = new SqlResourceInitializations(config.database, config.authority);
  }

  static ask(value: unknown): ISiteIconAsk {
    const ask = siteIconAskOf(value);
    if (!ask) throw new SiteIconCommandError('INVALID_INPUT', 400);
    return ask;
  }

  async #resource(): Promise<IResourceOwnership> {
    const known = await this.#ownership.lookup(this.config.binding.projectId, SITE_ICON_KIND, SITE_ICON_LOOKUP);
    if (known) {
      if (known.state !== 'live' || known.scopeId !== 'common') throw new SiteIconCommandError('CONFLICT');
      return known;
    }
    const seed = { projectId: this.config.binding.projectId, resourceId: crypto.randomUUID(), incarnation: crypto.randomUUID(),
      accessVersion: 1, kind: SITE_ICON_KIND, lookupKey: SITE_ICON_LOOKUP, scopeId: 'common' };
    const payload = JSON.stringify({ initializeFixedSiteIcon: true, ...seed });
    const result = await this.#initializations.reserveNew(seed, { operationId: crypto.randomUUID(), projectId: seed.projectId, resourceId: seed.resourceId, incarnation: seed.incarnation, accessVersion: seed.accessVersion,
      operation: 'save', payloadDigest: await ProjectCataloguePolicy.hash(payload), recovery: { payload } });
    if (!result.ok) throw new SiteIconCommandError('CONFLICT');
    const operation = result.mutation;
    try {
      this.#binding(operation);
      const handle = await this.#execution.claim(operation.operationId, operation.nonce);
      if (!handle) throw new IdentityError('IDENTITY_UNAVAILABLE');
      // Allocate the fixed metadata identity without touching R2. Actual metadata writes need the project projection lock.
      await this.#execution.step(handle, 'initialize-fixed-metadata', await ProjectCataloguePolicy.hash(payload), (checkpoint) => {
        checkpoint(); return Promise.resolve({ confirmed: true, value: null });
      });
      await this.#execution.finish(handle);
      if (!await this.#reservations.complete(operation.operationId, operation.nonce)) throw new IdentityError('IDENTITY_UNAVAILABLE');
    } catch {
      await this.#uncertain(operation); throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    const created = await this.#ownership.read(seed.projectId, seed.resourceId);
    if (!created) throw new IdentityError('IDENTITY_UNAVAILABLE'); return created;
  }

  #binding(operation: IResourceMutation): void {
    if (operation.authority.catalogue.sourceKey !== this.config.binding.sourceKey || operation.authority.catalogue.sourceGeneration !== this.config.binding.sourceGeneration) throw new IdentityError('FORBIDDEN');
  }

  async #uncertain(operation: IResourceMutation): Promise<void> {
    try {
      await this.#reservations.markUncertain(operation.operationId, operation.nonce);
    } catch { /* A persisted claim still blocks every competing executor. */ }
  }

  /** Each physical preparation request is signed/prepared before its new one-use SQL step. */
  #external(handle: object): typeof fetch {
    let sequence = 0;
    return async (input, init) => {
      const request = new Request(input, { ...init, redirect: 'manual' });
      const bodyDigest = await ProjectCataloguePolicy.hash(await request.clone().text());
      const digest = await ProjectCataloguePolicy.hash(JSON.stringify({ url: request.url, method: request.method, headers: [...request.headers].sort(), bodyDigest }));
      return this.#execution.step(handle, `icon-preparation-${++sequence}`, digest, async (checkpoint) => {
        checkpoint();
        const response = await this.config.fetch(request);
        const reader = response.body?.getReader(); const chunks: Uint8Array[] = []; let size = 0;
        if (reader) for (let next = await reader.read(); !next.done; next = await reader.read()) {
          size += next.value.byteLength;
          if (size > 2 * 1024 * 1024) {
            await reader.cancel(); throw new IdentityError('IDENTITY_UNAVAILABLE');
          }
          chunks.push(next.value);
        }
        const bytes = new Uint8Array(size); let offset = 0; for (const chunk of chunks) {
          bytes.set(chunk, offset); offset += chunk.byteLength;
        }
        return { confirmed: true, value: new Response([101, 204, 205, 304].includes(response.status) ? null : bytes, { status: response.status, headers: response.headers }) };
      });
    };
  }

  async #picture(ask: ISiteIconAsk, planning: ContentPlanningTransport, handle: object): Promise<TSiteIconPicture> {
    if (ask.svg !== undefined) return svgIcon(ask.svg);
    if (ask.picture) {
      try {
        return pictureIcon(Uint8Array.from(atob(ask.picture.base64), (one) => one.charCodeAt(0)), ask.picture.type);
      } catch (error) {
        if (error instanceof SiteIconError) throw error; throw new SiteIconCommandError('BAD_PICTURE', 400);
      }
    }
    const physical = this.#external(handle); const preparation: { failure: IdentityError | null } = { failure: null };
    const guarded: typeof fetch = async (input, init) => {
      try {
        return await physical(input, init);
      } catch (error) {
        preparation.failure = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE'); throw error;
      }
    };
    if (ask.url) {
      let target = ask.url;
      for (let redirect = 0; redirect < 5; redirect++) {
        let url: URL;
        try {
          url = new URL(target);
        } catch {
          throw new SiteIconCommandError('BAD_PICTURE', 400);
        }
        if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new SiteIconCommandError('BAD_PICTURE', 400);
        const response = await guarded(url, { headers: { accept: 'image/*' } });
        if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.has('location')) {
          target = new URL(response.headers.get('location')!, url).href; await response.body?.cancel(); continue;
        }
        if (response.ok) return pictureIcon(new Uint8Array(await response.arrayBuffer()), response.headers.get('content-type') ?? '', target);
        await response.body?.cancel(); break;
      }
      if (!ask.draw) throw new SiteIconCommandError('BAD_PICTURE', 400);
    }
    if (!ask.draw || !this.config.draw) throw new SiteIconCommandError('NOT_DRAWN', 400);
    const pointer = siteIconPointerOf(await planning.read(ICON_PATH));
    const previous = pointer?.type === 'image/svg+xml' ? siteIconPictureOf(await planning.read(iconDataPath(pointer.tag))) : null;
    let drawn: string | null;
    try {
      drawn = await this.config.draw({ name: this.config.name, about: ask.about ?? null, colors: ask.colors ?? [], previous: typeof previous?.body === 'string' ? previous.body : null }, guarded);
    } catch {
      if (preparation.failure) throw preparation.failure;
      throw new SiteIconCommandError('NOT_DRAWN', 503);
    }
    if (!drawn) throw new SiteIconCommandError('NOT_DRAWN', 400); return svgIcon(drawn);
  }

  async set(input: ISiteIconAsk): Promise<ISiteIconResult> {
    const ask = RootSiteIconExecutor.ask(input);
    let operation: IResourceMutation | null = null; let handle: object | null = null; let io: ContentExecutionIo | null = null; let planning: ContentPlanningTransport | null = null; let sealed = false;
    try {
      const ownership = await this.#resource();
      const commandDigest = await ProjectCataloguePolicy.hash(JSON.stringify({ projectId: ownership.projectId, resourceId: ownership.resourceId, incarnation: ownership.incarnation, accessVersion: ownership.accessVersion, ask }));
      const operationId = crypto.randomUUID(); const stagingRef = `__mosetta_mutations__/${operationId}/plan.json`;
      const reserveIntent = { operationId, projectId: ownership.projectId, resourceId: ownership.resourceId, incarnation: ownership.incarnation,
        accessVersion: ownership.accessVersion, operation: 'metadata' as const, payloadDigest: commandDigest, recovery: { stagingRef } };
      let result = await this.#reservations.reserve(reserveIntent);
      if (!result.ok && this.config.reconcileStale) {
        const reconciled = await this.config.reconcileStale();
        if (reconciled > 0) result = await this.#reservations.reserve(reserveIntent);
      }
      if (!result.ok) throw new SiteIconCommandError('CONFLICT'); operation = result.mutation; this.#binding(operation);
      handle = await this.#execution.claim(operation.operationId, operation.nonce); if (!handle) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const executionIo = new ContentExecutionIo(this.config.binding, this.#execution, handle);
      io = executionIo;
      planning = new ContentPlanningTransport(() => executionIo.planning(), (key, method) => method === 'put' && (key === ICON_PATH || key === GENERATION_PATH || /^icons\/[a-f0-9]{12}\.json$/.test(key)), (read) => executionIo.catalogue(read));
      const pointer = await planning.read(ICON_PATH);
      // A generic failed first click must not turn legacy bytes into trusted ownership on its next attempt.
      const provenance = await this.config.database.prepare('SELECT NOT EXISTS (SELECT 1 FROM resource_initializations WHERE project_id = ? AND resource_id = ?) '
        + 'OR EXISTS (SELECT 1 FROM resource_mutations WHERE project_id = ? AND resource_id = ? AND incarnation = ? AND operation = \'metadata\' AND state = \'completed\') AS trusted')
        .bind(ownership.projectId, ownership.resourceId, ownership.projectId, ownership.resourceId, ownership.incarnation).first<{ trusted: number }>();
      if (pointer !== null && (!provenance?.trusted || !siteIconPointerOf(pointer))) throw new SiteIconCommandError('LEGACY_REQUIRED');
      let icon: string | null = null;
      if (ask.remove) await planning.write(ICON_PATH, null);
      else {
        const picture = await this.#picture(ask, planning, handle);
        const words = 'svg' in picture ? picture.svg : picture.base64;
        const tag = (await ProjectCataloguePolicy.hash(picture.type + '\n' + words)).slice(0, 12); const key = iconDataPath(tag);
        const body = JSON.stringify(picture); const before = await planning.bytes(key);
        if (before !== null && before !== body) throw new SiteIconCommandError('CONFLICT');
        if (before === null) {
          planning.requireAbsent(key); await planning.writeBytes(key, body);
        }
        await planning.write(ICON_PATH, { tag, type: picture.type }); icon = siteIconAddress(tag);
      }
      await planning.write(GENERATION_PATH, { at: new Date().toISOString(), id: crypto.randomUUID() });
      const plan = await planning.plan(commandDigest, { icon }); const bytes = JSON.stringify(plan); const planDigest = await ProjectCataloguePolicy.hash(bytes);
      const condition = { ifNoneMatch: '*' as const, contentType: 'application/json; charset=utf-8' };
      const stageRequestDigest = await contentRequestDigest('put', stagingRef, planDigest, condition);
      sealed = true;
      await this.#execution.sealContentPlan(handle, { commandDigest, planDigest, stagingRef, stageRequestDigest,
        steps: plan.writes.map(({ method, key, bodyDigest, requestDigest }) => ({ method, key, bodyDigest, requestDigest })) });
      const staged = await io.planned(planDigest, -1, stageRequestDigest).put(stagingRef, bytes, condition); if (!staged.ok) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const response = await io.verification(planDigest).get(stagingRef); const verified = await response.json() as IContentWritePlan;
      if (verified.commandDigest !== commandDigest || verified.v !== 1) throw new IdentityError('IDENTITY_UNAVAILABLE');
      for (const [index, write] of verified.writes.entries()) {
        if (write.method !== 'put' || write.body === null) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const digest = await ProjectCataloguePolicy.hash(write.body); const requestDigest = await contentRequestDigest('put', write.key, digest, write.condition);
        if (digest !== write.bodyDigest || requestDigest !== write.requestDigest) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const done = await io.planned(planDigest, index, requestDigest).put(write.key, write.body, write.condition); if (!done.ok) throw new IdentityError('IDENTITY_UNAVAILABLE');
      }
      await this.#execution.finish(handle); handle = null;
      if (!await this.#reservations.complete(operation.operationId, operation.nonce)) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return { icon };
    } catch (error) {
      if (operation && !sealed && (error instanceof SiteIconCommandError || error instanceof SiteIconError) && !planning?.failed) {
        try {
          if (handle) await ((io?.steps ?? 0) === 0 ? this.#execution.abortBeforeSteps(handle) : this.#execution.finish(handle));
          await this.#reservations.markUncertain(operation.operationId, operation.nonce);
          if (!await this.#reservations.recover(operation.operationId, operation.nonce, false, 'Definite icon planning refusal; all physical reads confirmed and no sealed writes')) throw new IdentityError('IDENTITY_UNAVAILABLE');
        } catch {
          throw new IdentityError('IDENTITY_UNAVAILABLE');
        }
      } else if (operation) await this.#uncertain(operation);
      if (error instanceof SiteIconError) throw new SiteIconCommandError('BAD_PICTURE', 400);
      throw error;
    }
  }
}
