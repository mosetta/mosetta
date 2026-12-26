import { mediaReference, mediaReferences } from '@mosetta/content/media';
import type { IMediaResourceTarget } from '@mosetta/content/media';
import { Errors } from '@mosetta/core';
import type { FixedCredentialStoreReadAuthority } from '@mosetta/host-platform/authorities';
import { IdentityError } from '@mosetta/identity';
import { SqlContentManifest, SqlMediaApproval, SqlMediaListing } from '@mosetta/tenancy';
import type { IContentDraftRecord, IMediaListedRow, IMediaSavedRecord, IResourceAuthorityChallenge, IResourceOwnership } from '@mosetta/tenancy';
import { MediaAuthError, MediaIntegrityError, MediaRequestError, MediaUnavailableError } from './errors';
import { MediaResourceGate } from './mediaResourceGate';
import { MediaValidator } from './mediaValidation';

interface IApprovalPlan {
  readonly page: IResourceOwnership;
  readonly draft: IContentDraftRecord;
  readonly rows: readonly IMediaListedRow[];
}

function fileOf({ asset }: IMediaListedRow) {
  return { reference: mediaReference(asset), title: asset.title, type: asset.type };
}

function pending(plan: IApprovalPlan) {
  return { revision: String(plan.draft.seq), files: plan.rows.map(fileOf) };
}

function matches(approval: unknown, plan: IApprovalPlan): boolean {
  const { revision, files } = pending(plan);
  if (!approval || typeof approval !== 'object' || !('revision' in approval) || approval.revision !== revision
    || !('references' in approval) || !Array.isArray(approval.references)) return false;
  const refs = new Set<unknown>(approval.references);
  return refs.size === files.length && approval.references.length === files.length && files.every((file) => refs.has(file.reference));
}

function parseTarget(input: Record<string, unknown>) {
  const { target, draftId, name, kind } = input;
  if (!target || typeof target !== 'object' || !('resourceId' in target) || typeof target.resourceId !== 'string'
    || !('incarnation' in target) || !('accessVersion' in target) || typeof draftId !== 'string'
    || typeof name !== 'string' || (kind !== 'pages' && kind !== 'prefabs')) throw new MediaRequestError('Invalid draft target');
  return { target: { resourceId: target.resourceId, incarnation: target.incarnation, accessVersion: target.accessVersion }, draftId, name, kind };
}

interface IApprovalResult {
  revision: string;
  files: ReturnType<typeof fileOf>[];
  statuses?: (ReturnType<typeof fileOf> & { published: boolean })[];
  error?: 'changed' | 'failed';
}

/** The client may approve a set of references, never supply the document or select storage keys. */
export class MediaApproval {
  private readonly ledger: SqlMediaApproval;

  constructor(
    private readonly gate: MediaResourceGate,
    private readonly reads?: () => Promise<FixedCredentialStoreReadAuthority>,
    private readonly readBlob?: (key: string) => Promise<unknown>,
  ) {
    this.ledger = new SqlMediaApproval(gate.database);
  }

  async run(input: Record<string, unknown>): Promise<IApprovalResult> {
    if (!this.reads) throw MediaAuthError.invalidPass('Authentication required');
    const reader = await this.reads();
    const plan = await this.plan(input, reader);
    if (input.approval === undefined) return pending(plan);
    if (!matches(input.approval, plan)) return { ...pending(plan), error: 'changed' };
    if (!plan.rows.length) return pending(plan);
    let interrupted = false;
    try {
      await this.release(plan);
    } catch (error) {
      if (error instanceof MediaAuthError || (error instanceof IdentityError && (error.status === 401 || error.status === 403))) {
        throw error;
      }
      // fallback: reconcile against the primary ledger, never assume a failed request made no writes.
      interrupted = true;
    }
    const current = await this.plan(input, reader);
    const changed = current.draft.blobKey !== plan.draft.blobKey || current.draft.seq !== plan.draft.seq;
    const committed = await new SqlMediaListing(this.gate.database).listByProject(this.gate.projectId, {
      resourceIds: plan.rows.map((row) => row.asset.resourceId),
    });
    const published = new Set(committed.filter((row) => row.published).map((row) => row.asset.resourceId));
    const statuses = plan.rows.map((row) => ({ ...fileOf(row), published: published.has(row.asset.resourceId) }));
    const error = changed ? 'changed' : interrupted || current.rows.length ? 'failed' : undefined;
    return { ...pending(current), statuses, ...(error ? { error } : {}) };
  }

  private async readDraftDocument(blobKey: string): Promise<unknown> {
    if (!this.readBlob) return null;
    try {
      return await this.readBlob(blobKey);
    } catch (error) {
      if (!(error instanceof MediaUnavailableError)) throw error;
      // fallback: allow pre-indexed media_blob_refs when no content blob provider is wired
      return null;
    }
  }

  private async references(draft: IContentDraftRecord): Promise<IMediaResourceTarget[]> {
    const document = await this.readDraftDocument(draft.blobKey);
    if (document !== null && document !== undefined) {
      try {
        return mediaReferences(document);
      } catch (error) {
        throw new MediaRequestError('Draft contains malformed media references', {
          parentError: Errors.toError(error),
        });
      }
    }
    const indexed = await this.gate.database.prepare('SELECT refs_json FROM media_blob_refs WHERE project_id=? AND blob_key=?')
      .bind(this.gate.projectId, draft.blobKey).first<{ refs_json: string }>();
    if (indexed) return JSON.parse(indexed.refs_json) as IMediaResourceTarget[];
    throw MediaAuthError.forbidden('Draft unavailable');
  }

  private async plan(input: Record<string, unknown>, reader: FixedCredentialStoreReadAuthority): Promise<IApprovalPlan> {
    const { target, draftId, name, kind } = parseTarget(input);
    const { database, projectId } = this.gate;
    const entity = await new SqlContentManifest(database).readEntityById(projectId, target.resourceId);
    const draft = entity?.drafts.find((one) => one.draftId === draftId);
    if (!entity || !draft || entity.deleted || entity.kind !== kind || entity.name !== name
      || entity.ownership.incarnation !== target.incarnation || entity.ownership.accessVersion !== target.accessVersion) {
      throw MediaAuthError.forbidden('Draft unavailable');
    }
    const refs = await this.references(draft);
    const rows = refs.length ? await new SqlMediaListing(database).listByProject(projectId, {
      resourceIds: refs.map((ref) => ref.resourceId),
    }) : [];
    const expected = new Set(refs.map(mediaReference));
    const visible = await reader.confirmReadableBatch([entity.ownership, ...rows.filter((row) => !row.published).map((row) => row.ownership)]);
    if (!visible.has(target.resourceId) || rows.length !== refs.length || rows.some((row) => !expected.has(mediaReference(row.asset)) || (!row.published && !visible.has(row.asset.resourceId)))) {
      throw MediaAuthError.forbidden('Draft or referenced media unavailable');
    }
    return { draft, page: entity.ownership, rows: rows.filter((row) => !row.published) };
  }

  private async authorize(plan: IApprovalPlan) {
    const authority = this.gate.requireAuthority();
    const payloadDigest = await MediaResourceGate.digest(pending(plan));
    const challenges: IResourceAuthorityChallenge[] = [plan.page, ...plan.rows.map((row) => row.ownership)].map((ownership) => ({
      ownership,
      intent: {
        operation: 'publish', operationId: crypto.randomUUID(), projectId: ownership.projectId, resourceId: ownership.resourceId,
        incarnation: ownership.incarnation, accessVersion: ownership.accessVersion, payloadDigest, recovery: { payload: '{}' },
      },
    }));
    const handles = await authority.prepareMany(challenges);
    const checks = challenges.map((challenge, index) => authority.consume(handles[index], challenge));
    for (const check of checks) this.gate.assertBinding(check);
    return checks[0];
  }

  private async prepare(asset: IMediaSavedRecord, accessVersion: number, checkpoint: () => void) {
    const { resourceId, projectId, incarnation, savedVersion, sha256, finalKey } = asset;
    const source = await this.gate.storage.inspectSaved(asset, checkpoint);
    MediaValidator.assertStoredBytesMatch(source, asset);
    if (source.version !== savedVersion) throw new MediaIntegrityError('Saved media version changed');
    const payloadDigest = await MediaResourceGate.digest({
      action: 'publish-media', projectId, resourceId, incarnation, version: savedVersion, sha256, finalKey,
    });
    const copyDigest = await MediaResourceGate.digest({ payloadDigest, sourceVersion: source.version, sha256 });
    const seal = {
      resourceId, incarnation, accessVersion, savedVersion, sha256, copyDigest,
      operationId: crypto.randomUUID(), publicUrl: this.gate.storage.publicUrl(finalKey),
    };
    return { asset, source, seal };
  }

  private async release(plan: IApprovalPlan) {
    const { projectId, storage } = this.gate;
    const assets = await this.ledger.saved(projectId, plan.rows.map((row) => row.asset.resourceId));
    const versions = new Map(plan.rows.map((row) => [row.asset.resourceId, row.ownership.accessVersion]));
    if (assets.length !== plan.rows.length) throw MediaAuthError.forbidden('Media unavailable');
    const check = await this.authorize(plan);
    const checkpoint = () => this.gate.assertBinding(check);
    const prepared = await Promise.all(assets.map((asset) => this.prepare(asset, versions.get(asset.resourceId)!, checkpoint)));
    await this.ledger.seal(check, plan, prepared.map(({ seal }) => seal));
    const copies = await Promise.allSettled(prepared.map(async ({ asset, source, seal }) => {
      const { copyDigest, resourceId } = seal;
      const copied = await storage.publish({ asset, source, copyDigest, beforePublicWrite: checkpoint }, checkpoint);
      MediaValidator.assertStoredBytesMatch(copied, asset);
      const digest = await MediaResourceGate.digest({
        action: 'publish-media-copy', copyDigest, finalKey: asset.finalKey, publicVersion: copied.version, sha256: asset.sha256,
      });
      return { resourceId, copyDigest, version: copied.version, digest };
    }));
    await this.ledger.finish(projectId, copies.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []));
  }
}
