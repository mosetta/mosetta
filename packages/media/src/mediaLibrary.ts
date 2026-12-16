import { mediaReference, mediaReferences } from '@mosetta/content/media';
import type { IMediaResourceTarget } from '@mosetta/content/media';
import type { FixedCredentialStoreReadAuthority } from '@mosetta/host-platform/authorities';
import { SqlMediaLibrary, SqlMediaListing } from '@mosetta/tenancy';
import type { IMediaBlobIndex, IMediaDocument, IMediaListedRow } from '@mosetta/tenancy';
import { MediaAuthError, MediaRequestError, MediaUnavailableError } from './errors';
import { MediaResourceGate } from './mediaResourceGate';

interface IMediaUsage {
  kind: 'pages' | 'prefabs';
  scopeId: string;
  key: string;
  draft: boolean;
  draftId?: string;
  published: boolean;
}

interface IUsageSummary {
  readonly usages: Map<string, IMediaUsage>;
  historical: boolean;
  inUse: boolean;
}

function readMetadata(input: unknown) {
  const { title, description } = (input ?? {}) as Record<string, unknown>;
  if (typeof title !== 'string' || !title.trim() || title.length > 200
    || typeof description !== 'string' || description.length > 2000) {
    throw new MediaRequestError('Invalid media title or description');
  }
  return { title: title.trim(), description: description.trim() };
}

function addUsage(summary: IUsageSummary, doc: IMediaDocument, visible: boolean): void {
  if (doc.historical) {
    if (visible) summary.historical = true;
    return;
  }
  summary.inUse = true;
  if (!visible || !doc.ownership.scopeId) return;
  const id = doc.ownership.resourceId;
  const usage: IMediaUsage = summary.usages.get(id) ?? {
    kind: doc.kind, scopeId: doc.ownership.scopeId, key: doc.name, draft: false, published: false,
  };
  if (doc.draftId !== null) {
    usage.draft = true;
    usage.draftId ??= doc.draftId;
  } else {
    usage.published = true;
  }
  summary.usages.set(id, usage);
}

function libraryItem(row: IMediaListedRow, summary: IUsageSummary) {
  const { resourceId, incarnation, originalName, title, description, createdAt, type, size, sha256 } = row.asset;
  return {
    resourceId, incarnation, originalName, title, description, createdAt, type, size, sha256,
    reference: mediaReference(row.asset),
    scopeId: row.ownership.scopeId,
    name: originalName,
    published: row.published,
    ...(row.publicUrl ? { publicUrl: row.publicUrl } : {}),
    usages: [...summary.usages.values()],
    historical: summary.historical,
    inUse: summary.inUse,
  };
}

/** The caller sees only readable references. Delete protection covers every active document. */
export class MediaLibrary {
  readonly #sql: SqlMediaLibrary;

  constructor(
    private readonly gate: MediaResourceGate,
    private readonly reads?: () => Promise<FixedCredentialStoreReadAuthority>,
    private readonly readBlob?: (blobKey: string) => Promise<unknown>,
  ) {
    this.#sql = new SqlMediaLibrary(gate.database);
  }

  async run(input: Record<string, unknown>): Promise<unknown> {
    if (input.action === 'list') return { items: await this.list() };
    if (input.action !== 'edit' && input.action !== 'delete') throw new MediaRequestError('Unknown media library action');
    const target = { resourceId: input.resourceId, incarnation: input.incarnation } as IMediaResourceTarget;
    const metadata = input.action === 'edit' ? readMetadata(input.metadata) : null;
    const authority = this.gate.requireAuthority();
    const { ownership } = await this.gate.loadLiveTarget(target);
    const intent = {
      operationId: crypto.randomUUID(), projectId: this.gate.projectId,
      ...target, accessVersion: ownership.accessVersion,
      operation: metadata ? 'save' as const : 'delete' as const,
      payloadDigest: await MediaResourceGate.digest({ target, metadata }),
      recovery: { payload: JSON.stringify({ target, metadata }) },
    };
    const check = await this.gate.authorize(authority, intent, ownership);
    if (!metadata) {
      const [asset] = await this.list(target.resourceId);
      if (!asset) throw MediaAuthError.forbidden('Media is not readable');
      if (asset.inUse) return this.conflict(asset.usages);
    }
    if (!await this.#sql.mutate(check, ownership, metadata)) {
      const [current] = await this.list(target.resourceId);
      if (current?.inUse) return this.conflict(current.usages);
      return { error: { code: 'CONFLICT', message: 'Media or content changed. Refresh and retry.' }, usages: [] };
    }
    return { ok: true };
  }

  private conflict(usages: readonly IMediaUsage[]) {
    return {
      error: { code: 'MEDIA_IN_USE', message: 'This file is still used in a draft, page or prefab. Remove all references before deleting it.' },
      usages,
    };
  }

  private async list(resourceId?: string) {
    if (!this.reads) throw MediaAuthError.invalidPass('Media library requires an authenticated caller');
    const { projectId } = this.gate;
    const authority = await this.reads();
    const assets = await new SqlMediaListing(this.gate.database).listByProject(projectId, {
      all: true, resourceIds: resourceId ? [resourceId] : undefined,
    });
    if (!assets.length) return [];
    const documents = await this.#sql.documents(projectId);
    const owners = new Map(documents.map((doc) => [doc.ownership.resourceId, doc.ownership]));
    const allowed = await authority.confirmReadableBatch([...assets.map((row) => row.ownership), ...owners.values()]);
    const readable = assets.filter((row) => allowed.has(row.asset.resourceId));
    if (!readable.length) return [];
    const summaries = new Map<string, IUsageSummary>();
    for (const row of readable) summaries.set(mediaReference(row.asset), { usages: new Map(), historical: false, inUse: false });
    const recovered = await this.recover(documents);
    for (const doc of documents) {
      const refs = doc.refs ?? recovered.get(doc.blobKey) ?? [];
      for (const target of refs) {
        const summary = summaries.get(mediaReference(target));
        if (summary) addUsage(summary, doc, allowed.has(doc.ownership.resourceId));
      }
    }
    authority.checkpoint();
    return readable.map((row) => libraryItem(row, summaries.get(mediaReference(row.asset))!));
  }

  /** Backfill pre-index immutable documents once, with bounded I/O and a single SQL write. */
  private async recover(documents: readonly IMediaDocument[]) {
    const missing = new Set(documents.filter((doc) => doc.refs === null).map((doc) => doc.blobKey));
    const entries: IMediaBlobIndex[] = [];
    const iterator = missing.values();
    const worker = async () => {
      for (const blobKey of iterator) {
        if (!this.readBlob) throw new MediaUnavailableError('Missing media document reader');
        const doc = await this.readBlob(blobKey);
        if (!doc) {
          if (documents.some((item) => item.blobKey === blobKey && !item.historical)) {
            throw new MediaUnavailableError('An active content document is unavailable');
          }
          continue;
        }
        entries.push({ blobKey, refs: mediaReferences(doc) });
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, missing.size) }, worker));
    await this.#sql.index(this.gate.projectId, entries);
    return new Map(entries.map(({ blobKey, refs }) => [blobKey, refs]));
  }
}
