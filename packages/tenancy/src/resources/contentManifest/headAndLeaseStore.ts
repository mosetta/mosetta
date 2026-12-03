import type { ISiteManifest } from '@mosetta/content';
import { AccessPassPolicy, IdentityError } from '@mosetta/identity';
import type { ISqlDatabase, ISqlStatement } from '../../sql';
import type { IResourceAuthorityCheck } from '../model';
import { RESOURCE_SQL_NOW } from '../reserveSql';
import type { IResourceOwnershipRow } from '../sqlOwnership';
import { ContentManifestGuard } from './guard';
import { ContentManifestMappers } from './mappers';
import type {
  IContentBumpGenerationInput,
  IContentPreviewLeaseAsset,
  IContentRemoveIconInput,
  IContentSetIconInput,
  IContentUpdateConfigInput,
  ICreatePreviewLeaseDirectInput,
  TContentHeadMutationResult,
  TCreatePreviewLeaseDirectResult,
} from './mutationTypes';
import { ContentManifestValidator, ICON_TAG_RE, MAX_LEASE_ASSETS, SHA256_RE } from './validators';

/** Project manifest head mutations, R2 sync checkpoints, and direct preview lease issuance. */
export class ContentManifestHeadStore {
  constructor(
    private readonly db: ISqlDatabase,
    private readonly guard: ContentManifestGuard,
    private readonly now: () => number,
  ) {}

  private async mutateHead(params: {
    readonly authorityJson: string;
    readonly projectId: string;
    readonly upsertStatement: ISqlStatement;
    readonly buildManifest: (projectId: string) => Promise<ISiteManifest>;
  }): Promise<TContentHeadMutationResult> {
    try {
      await this.db.batch([
        this.guard.authorityGate(params.authorityJson, params.projectId),
        params.upsertStatement,
        this.guard.assertChanged(),
      ]);
    } catch (error) {
      if (!ContentManifestGuard.isBatchGuardError(error)) throw new IdentityError('IDENTITY_UNAVAILABLE');
      return { ok: false, code: 'FORBIDDEN' };
    }
    const manifest = await params.buildManifest(params.projectId);
    return { ok: true, revision: manifest.revision, generation: manifest.generation, manifest };
  }

  setIcon(
    authority: IResourceAuthorityCheck,
    input: IContentSetIconInput,
    buildManifest: (projectId: string) => Promise<ISiteManifest>,
  ): Promise<TContentHeadMutationResult> {
    const authorityJson = ContentManifestValidator.serializeAuthority(authority);
    if (!input
      || !AccessPassPolicy.text(input.projectId, 512)
      || !ICON_TAG_RE.test(input.tag)
      || !AccessPassPolicy.text(input.type, 128)
      || !AccessPassPolicy.text(input.generation, 256)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const nowMs = ContentManifestValidator.resolveNowMs(input.nowMs, this.now);
    return this.mutateHead({
      authorityJson,
      projectId: input.projectId,
      buildManifest,
      upsertStatement: this.db.prepare(
        'INSERT INTO project_content_heads (project_id, revision, generation, config_json, icon_tag, icon_type, synced_revision, updated_at_ms) '
        + 'VALUES (?, 1, ?, \'{}\', ?, ?, 0, ?) '
        + 'ON CONFLICT (project_id) DO UPDATE SET '
        + 'revision = project_content_heads.revision + 1, '
        + 'generation = excluded.generation, '
        + 'icon_tag = excluded.icon_tag, '
        + 'icon_type = excluded.icon_type, '
        + 'updated_at_ms = excluded.updated_at_ms',
      ).bind(input.projectId, input.generation, input.tag, input.type, nowMs),
    });
  }

  removeIcon(
    authority: IResourceAuthorityCheck,
    input: IContentRemoveIconInput,
    buildManifest: (projectId: string) => Promise<ISiteManifest>,
  ): Promise<TContentHeadMutationResult> {
    const authorityJson = ContentManifestValidator.serializeAuthority(authority);
    if (!input || !AccessPassPolicy.text(input.projectId, 512) || !AccessPassPolicy.text(input.generation, 256)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const nowMs = ContentManifestValidator.resolveNowMs(input.nowMs, this.now);
    return this.mutateHead({
      authorityJson,
      projectId: input.projectId,
      buildManifest,
      upsertStatement: this.db.prepare(
        'INSERT INTO project_content_heads (project_id, revision, generation, config_json, icon_tag, icon_type, synced_revision, updated_at_ms) '
        + 'VALUES (?, 1, ?, \'{}\', NULL, NULL, 0, ?) '
        + 'ON CONFLICT (project_id) DO UPDATE SET '
        + 'revision = project_content_heads.revision + 1, '
        + 'generation = excluded.generation, '
        + 'icon_tag = NULL, '
        + 'icon_type = NULL, '
        + 'updated_at_ms = excluded.updated_at_ms',
      ).bind(input.projectId, input.generation, nowMs),
    });
  }

  updateConfig(
    authority: IResourceAuthorityCheck,
    input: IContentUpdateConfigInput,
    buildManifest: (projectId: string) => Promise<ISiteManifest>,
  ): Promise<TContentHeadMutationResult> {
    const authorityJson = ContentManifestValidator.serializeAuthority(authority);
    if (!input
      || !AccessPassPolicy.text(input.projectId, 512)
      || !input.config || typeof input.config !== 'object' || Array.isArray(input.config)
      || !AccessPassPolicy.text(input.generation, 256)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const nowMs = ContentManifestValidator.resolveNowMs(input.nowMs, this.now);
    const config = ContentManifestMappers.normalizeConfig(input.config);
    return this.mutateHead({
      authorityJson,
      projectId: input.projectId,
      buildManifest,
      upsertStatement: this.db.prepare(
        'INSERT INTO project_content_heads (project_id, revision, generation, config_json, synced_revision, updated_at_ms) '
        + 'VALUES (?, 1, ?, ?, 0, ?) '
        + 'ON CONFLICT (project_id) DO UPDATE SET '
        + 'revision = project_content_heads.revision + 1, '
        + 'generation = excluded.generation, '
        + 'config_json = excluded.config_json, '
        + 'updated_at_ms = excluded.updated_at_ms',
      ).bind(input.projectId, input.generation, JSON.stringify(config), nowMs),
    });
  }

  bumpGeneration(
    authority: IResourceAuthorityCheck,
    input: IContentBumpGenerationInput,
    buildManifest: (projectId: string) => Promise<ISiteManifest>,
  ): Promise<TContentHeadMutationResult> {
    const authorityJson = ContentManifestValidator.serializeAuthority(authority);
    if (!input || !AccessPassPolicy.text(input.projectId, 512) || !AccessPassPolicy.text(input.generation, 256)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const nowMs = ContentManifestValidator.resolveNowMs(input.nowMs, this.now);
    return this.mutateHead({
      authorityJson,
      projectId: input.projectId,
      buildManifest,
      upsertStatement: this.db.prepare(
        'INSERT INTO project_content_heads (project_id, revision, generation, config_json, synced_revision, updated_at_ms) '
        + 'VALUES (?, 1, ?, \'{}\', 0, ?) '
        + 'ON CONFLICT (project_id) DO UPDATE SET '
        + 'revision = project_content_heads.revision + 1, '
        + 'generation = excluded.generation, '
        + 'updated_at_ms = excluded.updated_at_ms',
      ).bind(input.projectId, input.generation, nowMs),
    });
  }

  async markManifestSynced(projectId: string, revision: number, etag: string | null): Promise<boolean> {
    if (!AccessPassPolicy.text(projectId, 512)) throw new IdentityError('INVALID_REQUEST');
    ContentManifestValidator.assertNonNegativeInt(revision);
    if (etag !== null && !AccessPassPolicy.text(etag, 512)) throw new IdentityError('INVALID_REQUEST');
    const result = await this.db.prepare(
      'UPDATE project_content_heads SET synced_revision = ?, manifest_etag = ? '
      + 'WHERE project_id = ? AND (synced_revision < ? OR (synced_revision = ? AND manifest_etag IS NULL AND ? IS NOT NULL))',
    ).bind(revision, etag, projectId, revision, revision, etag).run();
    return (result.meta.changes ?? 0) === 1;
  }

  private static assertLeaseAsset(asset: IContentPreviewLeaseAsset): void {
    if (!asset
      || !AccessPassPolicy.text(asset.resourceId, 512)
      || !AccessPassPolicy.text(asset.incarnation, 512)
      || !Number.isSafeInteger(asset.accessVersion) || asset.accessVersion < 1
      || !AccessPassPolicy.text(asset.version, 512)
      || !SHA256_RE.test(asset.sha256)) {
      throw new IdentityError('INVALID_REQUEST');
    }
  }

  private validatePreviewLeaseInput(input: ICreatePreviewLeaseDirectInput): readonly IContentPreviewLeaseAsset[] {
    if (!input
      || !SHA256_RE.test(input.leaseId)
      || !AccessPassPolicy.text(input.projectId, 512)
      || !AccessPassPolicy.text(input.pageResourceId, 512)
      || !AccessPassPolicy.text(input.pageIncarnation, 512)
      || !AccessPassPolicy.text(input.previewToken, 512)
      || !Array.isArray(input.assets) || input.assets.length === 0 || input.assets.length > MAX_LEASE_ASSETS) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const assets: readonly IContentPreviewLeaseAsset[] = input.assets;
    ContentManifestValidator.assertPositiveInt(input.pageAccessVersion);
    ContentManifestValidator.assertPositiveInt(input.expiresAtMs);
    for (const asset of assets) ContentManifestHeadStore.assertLeaseAsset(asset);
    return assets;
  }

  async createPreviewLeaseDirect(
    authority: IResourceAuthorityCheck,
    input: ICreatePreviewLeaseDirectInput,
  ): Promise<TCreatePreviewLeaseDirectResult> {
    const authorityJson = ContentManifestValidator.serializeAuthority(authority);
    const assets = this.validatePreviewLeaseInput(input);
    const assetsJson = JSON.stringify(assets.map((one) => ({
      resourceId: one.resourceId,
      incarnation: one.incarnation,
      accessVersion: one.accessVersion,
      version: one.version,
      sha256: one.sha256,
    })));

    try {
      await this.db.batch([
        this.guard.authorityGate(authorityJson, input.projectId),
        this.db.prepare(
          'INSERT INTO media_preview_leases (id, project_id, operation_id, preview_token, assets_json, expires_at_ms) '
          + 'SELECT ?, r.project_id, NULL, ?, ?, ? FROM resource_ownership r '
          + 'WHERE r.project_id = ? AND r.resource_id = ? AND r.incarnation = ? AND r.access_version = ? '
          + 'AND r.kind IN (\'pages\', \'prefabs\') AND r.state = \'live\' AND r.scope_id IS NOT NULL '
          + `AND NOT EXISTS (SELECT 1 FROM json_each(?) j WHERE NOT EXISTS (
              SELECT 1 FROM resource_ownership o JOIN media_saved_resources s
                ON s.project_id=o.project_id AND s.resource_id=o.resource_id AND s.incarnation=o.incarnation
              WHERE o.project_id=r.project_id AND o.resource_id=json_extract(j.value,'$.resourceId')
                AND o.incarnation=json_extract(j.value,'$.incarnation') AND o.access_version=json_extract(j.value,'$.accessVersion')
                AND o.kind='media' AND o.state='live' AND o.scope_id IS NOT NULL
                AND s.saved_version=json_extract(j.value,'$.version') AND s.sha256=json_extract(j.value,'$.sha256')
            )) `
          + `AND ? > ${RESOURCE_SQL_NOW}`,
        ).bind(
          input.leaseId, input.previewToken, assetsJson, input.expiresAtMs,
          input.projectId, input.pageResourceId, input.pageIncarnation, input.pageAccessVersion, assetsJson, input.expiresAtMs,
        ),
        this.guard.assertChanged(),
      ]);
      return { ok: true, leaseId: input.leaseId };
    } catch (error) {
      if (!ContentManifestGuard.isBatchGuardError(error)) throw new IdentityError('IDENTITY_UNAVAILABLE');
      if (!(await this.guard.isAuthorityLive(authorityJson, input.projectId))) return { ok: false, code: 'FORBIDDEN' };
      const ownershipRow = await this.db.prepare('SELECT * FROM resource_ownership WHERE project_id = ? AND resource_id = ?')
        .bind(input.projectId, input.pageResourceId)
        .first<IResourceOwnershipRow>();
      if (!ownershipRow || ownershipRow.state !== 'live') return { ok: false, code: 'NOT_FOUND' };
      return { ok: false, code: 'CONFLICT' };
    }
  }
}
