// The revision state machine over a content transport.
//   draft  ──publish──▶ published (= live, exactly one) ──next publish──▶ archived
// published/archived are immutable: every mutation here checks the meta first, and the dev provider
// independently enforces the same transitions on its side of the trust boundary.
import { DiInject, DiService, SingleDiToken } from '@distrojs/di';
import {
  ContentKind,
  IContentEntity,
  IContentMeta,
  ILoadedContent,
  maxRevision,
  PrefabType,
  RevisionStatus,
} from './model';
import { entityPath, listPrefix, metaPath, versionPath } from './paths';
import { CONTENT_TRANSPORT_TOKEN } from './transport';
// import type: the name sits in a DECORATED signature — emitDecoratorMetadata under
// isolatedModules refuses a value-import there (TS1272); di uses explicit tokens, no metadata
import type { IContentTransport } from './transport';

export type ContentErrorCode = 'NOT_FOUND' | 'ALREADY_EXISTS' | 'NO_REVISION' | 'NOT_A_DRAFT';

export class ContentError extends Error {
  constructor(
    readonly code: ContentErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export const CONTENT_REPOSITORY_TOKEN = new SingleDiToken<ContentRepository>('CONTENT_REPOSITORY_TOKEN');

@DiService(CONTENT_REPOSITORY_TOKEN)
export class ContentRepository {
  constructor(
    @DiInject(CONTENT_TRANSPORT_TOKEN)
    private readonly transport: IContentTransport,
  ) {}

  async list(kind: ContentKind): Promise<IContentEntity[]> {
    const names = await this.transport.list(listPrefix(kind));
    const entities: IContentEntity[] = [];
    for (const name of names) {
      const meta = (await this.transport.read(metaPath(kind, name))) as IContentMeta | null;
      if (meta) entities.push({ name, meta });
    }
    return entities;
  }

  /** rev omitted → live, or the newest revision while nothing is published yet */
  async load<TDoc>(kind: ContentKind, name: string, rev?: number): Promise<ILoadedContent<TDoc>> {
    const meta = await this.requireMeta(kind, name);
    const revToLoad = rev ?? meta.live ?? maxRevision(meta);
    if (revToLoad == null || !meta.versions[String(revToLoad)]) {
      throw new ContentError('NO_REVISION', `${kind}/${name} has no revision ${revToLoad ?? '(none)'}`);
    }
    const doc = await this.transport.read(versionPath(kind, name, revToLoad));
    if (doc == null) {
      throw new ContentError('NO_REVISION', `${kind}/${name} revision ${revToLoad} file is missing`);
    }
    return { name, meta, rev: revToLoad, doc: doc as TDoc };
  }

  /** creates the entity with revision 1 as a draft */
  async create(kind: ContentKind, name: string, doc: unknown, type?: PrefabType): Promise<number> {
    const existing = await this.transport.read(metaPath(kind, name));
    if (existing) throw new ContentError('ALREADY_EXISTS', `${kind}/${name} already exists`);
    const meta: IContentMeta = { live: null, versions: { 1: 'draft' }, ...(type ? { type } : {}) };
    // meta first: the provider's enforcement admits version writes only for revisions it knows as drafts
    await this.transport.write(metaPath(kind, name), meta);
    await this.transport.write(versionPath(kind, name, 1), doc);
    return 1;
  }

  async saveDraft(kind: ContentKind, name: string, rev: number, doc: unknown): Promise<void> {
    const meta = await this.requireMeta(kind, name);
    this.requireDraft(meta, kind, name, rev);
    await this.transport.write(versionPath(kind, name, rev), doc);
  }

  /** copies `fromRev` (default: live, else newest) into a fresh draft revision (max+1) */
  async createDraft(kind: ContentKind, name: string, fromRev?: number): Promise<{ rev: number; doc: unknown }> {
    const meta = await this.requireMeta(kind, name);
    const sourceRev = fromRev ?? meta.live ?? maxRevision(meta);
    if (sourceRev == null || !meta.versions[String(sourceRev)]) {
      throw new ContentError('NO_REVISION', `${kind}/${name} has no source revision ${sourceRev ?? '(none)'}`);
    }
    const doc = await this.transport.read(versionPath(kind, name, sourceRev));
    if (doc == null) {
      throw new ContentError('NO_REVISION', `${kind}/${name} revision ${sourceRev} file is missing`);
    }
    const rev = (maxRevision(meta) ?? 0) + 1;
    const versions: Record<string, RevisionStatus> = { ...meta.versions, [String(rev)]: 'draft' };
    await this.transport.write(metaPath(kind, name), { ...meta, versions });
    await this.transport.write(versionPath(kind, name, rev), doc);
    return { rev, doc };
  }

  /** promotes a draft to published (live); the previous live becomes archived */
  async publish(kind: ContentKind, name: string, rev: number): Promise<void> {
    const meta = await this.requireMeta(kind, name);
    this.requireDraft(meta, kind, name, rev);
    const versions: Record<string, RevisionStatus> = { ...meta.versions, [String(rev)]: 'published' };
    if (meta.live != null && meta.live !== rev) versions[String(meta.live)] = 'archived';
    await this.transport.write(metaPath(kind, name), { ...meta, live: rev, versions });
  }

  async discardDraft(kind: ContentKind, name: string, rev: number): Promise<void> {
    const meta = await this.requireMeta(kind, name);
    this.requireDraft(meta, kind, name, rev);
    const versions: Record<string, RevisionStatus> = { ...meta.versions };
    delete versions[String(rev)];
    // meta first: once the revision is unknown, the provider treats the version file as deletable
    await this.transport.write(metaPath(kind, name), { ...meta, versions });
    await this.transport.delete(versionPath(kind, name, rev));
  }

  /** removes the entity with its whole history (the provider deletes the entity folder) */
  async delete(kind: ContentKind, name: string): Promise<void> {
    await this.requireMeta(kind, name);
    await this.transport.delete(entityPath(kind, name));
  }

  private async requireMeta(kind: ContentKind, name: string): Promise<IContentMeta> {
    const meta = (await this.transport.read(metaPath(kind, name))) as IContentMeta | null;
    if (!meta) throw new ContentError('NOT_FOUND', `${kind}/${name} does not exist`);
    return meta;
  }

  private requireDraft(meta: IContentMeta, kind: ContentKind, name: string, rev: number): void {
    const status = meta.versions[String(rev)];
    if (!status) throw new ContentError('NO_REVISION', `${kind}/${name} has no revision ${rev}`);
    if (status !== 'draft') {
      throw new ContentError('NOT_A_DRAFT', `${kind}/${name} revision ${rev} is ${status} (immutable)`);
    }
  }
}
