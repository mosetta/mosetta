import { mediaReference } from '@mosetta/content/media';
import type { IMediaResourceTarget } from '@mosetta/content/media';
import type { FixedCredentialStoreReadAuthority } from '@mosetta/host-platform/authorities';
import { SqlMediaLibrary, SqlMediaListing, SqlMediaPage } from '@mosetta/tenancy';
import type { IMediaDocument, IMediaListedRow } from '@mosetta/tenancy';
import { MediaAuthError, MediaRequestError, MediaUnavailableError } from './errors';
import {
  addDocumentUsage,
  encodePageCursor,
  encodeSearchCursor,
  formatLibraryItem,
  parseListRequest,
  parseMetadataInput,
} from './mediaLibraryCodec';
import type { IMediaLibraryItem, IMediaUsage, IUsageSummary } from './mediaLibraryCodec';
import { resolveBatchDocumentMediaRefs } from './mediaRefScanner';
import { MediaResourceGate } from './mediaResourceGate';
import { buildSqlSearchPatterns, rankMediaItems } from './mediaSearch';
import { decodeWebpThumbnail, mediaThumbKeyOf } from './mediaThumbStore';
import type { IMediaThumbStore } from './mediaThumbStore';
import { MediaValidator } from './mediaValidation';

const CANDIDATE_SEARCH_LIMIT = 500;
const MAX_HISTORICAL_BACKFILL_PER_CALL = 16;
const BACKFILL_BLOB_CONCURRENCY = 8;

export interface IMediaLibraryListResult {
  readonly items: readonly IMediaLibraryItem[];
  readonly totalCount: number;
  readonly nextCursor: string | null;
}

export interface IMediaLibraryDeps {
  readonly reads?: () => Promise<FixedCredentialStoreReadAuthority>;
  readonly readBlob?: (blobKey: string) => Promise<unknown>;
  readonly thumbs?: IMediaThumbStore | null;
}

/** The caller sees only readable references. Delete protection covers every active document. */
export class MediaLibrary {
  readonly #sql: SqlMediaLibrary;

  readonly #listing: SqlMediaListing;

  readonly #pages: SqlMediaPage;

  readonly #reads?: () => Promise<FixedCredentialStoreReadAuthority>;

  readonly #readBlob?: (blobKey: string) => Promise<unknown>;

  readonly #thumbs?: IMediaThumbStore | null;

  constructor(private readonly gate: MediaResourceGate, deps: IMediaLibraryDeps = {}) {
    this.#reads = deps.reads;
    this.#readBlob = deps.readBlob;
    this.#thumbs = deps.thumbs;
    this.#sql = new SqlMediaLibrary(gate.database);
    this.#listing = new SqlMediaListing(gate.database);
    this.#pages = new SqlMediaPage(gate.database);
  }

  async run(input: Record<string, unknown>): Promise<unknown> {
    if (!this.#reads) this.gate.requireAuthority();
    if (input.action === 'list') return this.listPage(input);
    if (input.action === 'get') return { item: await this.getOne(input.resourceId) };
    if (input.action === 'checkDuplicate') return { duplicate: await this.checkDuplicate(input.sha256) };
    if (input.action === 'edit' || input.action === 'saveMeta' || input.action === 'delete') {
      return this.mutateItem(input);
    }
    throw new MediaRequestError('Unknown media library action');
  }

  private prepareThumb(input: Record<string, unknown>, target: IMediaResourceTarget, isDelete: boolean) {
    if (isDelete || typeof input.thumbBase64 !== 'string' || !input.thumbBase64.length) {
      return { thumbBytes: null, thumbKey: null };
    }
    const thumbBytes = decodeWebpThumbnail(input.thumbBase64);
    const thumbKey = this.#thumbs ? mediaThumbKeyOf(target.resourceId, target.incarnation) : null;
    return { thumbBytes, thumbKey };
  }

  private async mutateItem(input: Record<string, unknown>): Promise<unknown> {
    const authority = this.gate.requireAuthority();
    const target = { resourceId: input.resourceId, incarnation: input.incarnation } as IMediaResourceTarget;
    const isDelete = input.action === 'delete';
    const metadata = isDelete ? null : parseMetadataInput(input.metadata);
    const { thumbBytes, thumbKey } = this.prepareThumb(input, target, isDelete);
    const finalMeta = metadata ? { ...metadata, ...(thumbKey ? { thumbKey } : {}) } : null;
    const { ownership } = await this.gate.loadLiveTarget(target);
    const intent = {
      operationId: crypto.randomUUID(), projectId: this.gate.projectId,
      ...target, accessVersion: ownership.accessVersion,
      operation: isDelete ? 'delete' as const : 'save' as const,
      payloadDigest: await MediaResourceGate.digest({ target, metadata: finalMeta }),
      recovery: { payload: JSON.stringify({ target, metadata: finalMeta }) },
    };
    const check = await this.gate.authorize(authority, intent, ownership);
    const blocked = await this.beforeMutate(target, { isDelete, thumbBytes, thumbKey });
    if (blocked) return blocked;
    if (!await this.#sql.mutate(check, ownership, finalMeta)) {
      const current = await this.getOne(target.resourceId);
      if (current?.inUse) return this.conflict(current.usages);
      return { error: { code: 'CONFLICT', message: 'Media or content changed. Refresh and retry.' }, usages: [] };
    }
    return input.action === 'saveMeta' ? { ok: true, item: await this.getOne(target.resourceId) } : { ok: true };
  }

  private async beforeMutate(
    target: IMediaResourceTarget,
    ctx: { readonly isDelete: boolean; readonly thumbBytes: Uint8Array | null; readonly thumbKey: string | null },
  ): Promise<unknown> {
    if (ctx.isDelete) {
      const asset = await this.getOne(target.resourceId);
      if (!asset) throw MediaAuthError.forbidden('Media is not readable');
      return asset.inUse ? this.conflict(asset.usages) : null;
    }
    if (ctx.thumbBytes && ctx.thumbKey && this.#thumbs) {
      await this.#thumbs.put(ctx.thumbKey, ctx.thumbBytes);
    }
    return null;
  }

  private conflict(usages: readonly IMediaUsage[]) {
    return {
      error: { code: 'MEDIA_IN_USE', message: 'This file is still used in a draft, page or prefab. Remove all references before deleting it.' },
      usages,
    };
  }

  private async listPage(input: Record<string, unknown>): Promise<IMediaLibraryListResult> {
    if (!this.#reads) throw MediaAuthError.invalidPass('Media library requires an authenticated caller');
    const req = parseListRequest(input);
    const { projectId } = this.gate;
    const authority = await this.#reads();
    await this.ensureIndexed();

    if (req.query.length > 0) {
      return this.listSearchPage(authority, req);
    }

    const page = await this.#pages.listPage(projectId, {
      limit: req.limit,
      cursor: req.cursor,
      kind: req.kind,
      publication: req.publication,
      unused: req.unused,
    });
    if (page.rows.length === 0) {
      authority.checkpoint();
      return { items: [], totalCount: page.totalCount, nextCursor: null };
    }
    const items = await this.hydrateRows(authority, page.rows);
    if (items.length === 0) {
      return { items: [], totalCount: 0, nextCursor: null };
    }
    const filteredOut = page.rows.length - items.length;
    return {
      items,
      totalCount: Math.max(items.length, page.totalCount - filteredOut),
      nextCursor: page.nextCursor ? encodePageCursor(page.nextCursor) : null,
    };
  }

  private async listSearchPage(
    authority: FixedCredentialStoreReadAuthority,
    req: ReturnType<typeof parseListRequest>,
  ): Promise<IMediaLibraryListResult> {
    const patterns = buildSqlSearchPatterns(req.query);
    const candidates = await this.#pages.listPage(this.gate.projectId, {
      candidateLimit: CANDIDATE_SEARCH_LIMIT,
      kind: req.kind,
      publication: req.publication,
      unused: req.unused,
      searchPatterns: patterns,
    });
    if (candidates.rows.length === 0) {
      authority.checkpoint();
      return { items: [], totalCount: 0, nextCursor: null };
    }
    const ranked = rankMediaItems(candidates.rows, req.query, (row) => [
      row.asset.title,
      row.asset.originalName,
      row.asset.description,
    ]);
    const allowedAssets = await authority.confirmReadableBatch(ranked.map((row) => row.ownership));
    const readable = ranked.filter((row) => allowedAssets.has(row.asset.resourceId));
    const totalCount = readable.length;
    const pageRows = readable.slice(req.searchOffset, req.searchOffset + req.limit);
    const nextOffset = req.searchOffset + pageRows.length;
    const items = pageRows.length > 0 ? await this.hydrateRows(authority, pageRows, allowedAssets) : [];
    return {
      items,
      totalCount,
      nextCursor: nextOffset < totalCount ? encodeSearchCursor(nextOffset) : null,
    };
  }

  private async getOne(rawResourceId: unknown): Promise<IMediaLibraryItem | null> {
    if (!this.#reads) throw MediaAuthError.invalidPass('Media library requires an authenticated caller');
    if (typeof rawResourceId !== 'string' || !rawResourceId.trim()) {
      throw new MediaRequestError('Media resourceId is required');
    }
    const authority = await this.#reads();
    await this.ensureIndexed();
    const rows = await this.#listing.listByProject(this.gate.projectId, {
      resourceIds: [rawResourceId],
      limit: 1,
    });
    if (rows.length === 0) {
      authority.checkpoint();
      return null;
    }
    const items = await this.hydrateRows(authority, rows);
    return items[0] ?? null;
  }

  private async checkDuplicate(rawSha256: unknown): Promise<IMediaLibraryItem | null> {
    if (!this.#reads) throw MediaAuthError.invalidPass('Media library requires an authenticated caller');
    if (!MediaValidator.isSha256Hex(rawSha256)) {
      throw new MediaRequestError('Media sha256 must be a 64-char lowercase hex digest');
    }
    const authority = await this.#reads();
    const rows = await this.#listing.listByProject(this.gate.projectId, {
      sha256: rawSha256,
      limit: 5,
    });
    if (rows.length === 0) {
      authority.checkpoint();
      return null;
    }
    const items = await this.hydrateRows(authority, rows);
    return items[0] ?? null;
  }

  private async hydrateRows(
    authority: FixedCredentialStoreReadAuthority,
    rows: readonly IMediaListedRow[],
    preConfirmedAssets?: ReadonlySet<string>,
  ): Promise<IMediaLibraryItem[]> {
    const resourceIds = rows.map((row) => row.asset.resourceId);
    const documents = await this.#sql.usagesForResources(this.gate.projectId, resourceIds);
    const owners = new Map(documents.map((doc) => [doc.ownership.resourceId, doc.ownership]));
    const batch = preConfirmedAssets
      ? [...owners.values()]
      : [...rows.map((row) => row.ownership), ...owners.values()];
    const confirmed = batch.length > 0 ? await authority.confirmReadableBatch(batch) : new Set<string>();
    const allowedAssets = preConfirmedAssets ?? confirmed;
    const readable = rows.filter((row) => allowedAssets.has(row.asset.resourceId));
    if (readable.length === 0) {
      authority.checkpoint();
      return [];
    }
    const summaries = new Map<string, IUsageSummary>();
    for (const row of readable) {
      summaries.set(mediaReference(row.asset), { usages: new Map(), historical: false, inUse: false });
    }
    for (const doc of documents) {
      for (const target of doc.refs ?? []) {
        const summary = summaries.get(mediaReference(target));
        if (summary) addDocumentUsage(summary, doc, confirmed.has(doc.ownership.resourceId));
      }
    }
    authority.checkpoint();
    return readable.map((row) => formatLibraryItem(row, summaries.get(mediaReference(row.asset))!));
  }

  /** Backfill pre-v3 or unindexed immutable documents with bounded I/O and O(1) SQL. */
  private async ensureIndexed(): Promise<void> {
    const pending: readonly IMediaDocument[] = await this.#sql.unindexedDocuments(this.gate.projectId);
    if (pending.length === 0) return;
    const activeKeys = new Set<string>();
    const historicalKeys = new Set<string>();
    for (const doc of pending) {
      if (!doc.historical) activeKeys.add(doc.blobKey);
      else if (!activeKeys.has(doc.blobKey) && historicalKeys.size < MAX_HISTORICAL_BACKFILL_PER_CALL) {
        historicalKeys.add(doc.blobKey);
      }
    }
    const batch = [...activeKeys, ...historicalKeys];
    const loaded: { readonly blobKey: string; readonly document: unknown }[] = [];
    const iterator = batch.values();
    const worker = async (): Promise<void> => {
      for (const blobKey of iterator) {
        if (!this.#readBlob) throw new MediaUnavailableError('Missing media document reader');
        const document = await this.#readBlob(blobKey);
        if (!document) {
          if (activeKeys.has(blobKey)) throw new MediaUnavailableError('An active content document is unavailable');
          continue;
        }
        loaded.push({ blobKey, document });
      }
    };
    await Promise.all(Array.from({ length: Math.min(BACKFILL_BLOB_CONCURRENCY, batch.length) }, worker));
    if (loaded.length === 0) return;
    const entries = await resolveBatchDocumentMediaRefs(this.#sql, this.gate.projectId, loaded);
    await this.#sql.index(this.gate.projectId, entries);
  }
}
