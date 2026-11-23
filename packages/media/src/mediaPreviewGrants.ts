import { IdentityError } from '@mosetta/identity';
import { SqlContentManifest } from '@mosetta/tenancy';
import type { IMediaSavedRecord, IResourceAuthorityCheck, IResourceOwnership, ISqlDatabase } from '@mosetta/tenancy';
import type { IResourceReadLease } from '@mosetta/host-platform/authorities';
import { isMediaTarget } from '@mosetta/content/media';
import { signToken, verifyToken } from '@mosetta/host-platform/tokens';

export interface IMediaSharedAsset {
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
  readonly version: string;
  readonly sha256: string;
}

/** Explicit technical read transfer, separate from every human identity/session protocol. */
export class MediaPreviewGrants {
  constructor(
    private readonly db: ISqlDatabase,
    private readonly projectId: string,
    private readonly secret: string,
    private readonly source: {
      readonly sourceKey: string;
      readonly sourceGeneration: number;
    },
    private readonly now: () => number = Date.now,
  ) { }

  async issueDirect(
    authority: IResourceAuthorityCheck,
    input: {
      readonly pageOwnership: Pick<IResourceOwnership, 'resourceId' | 'incarnation' | 'accessVersion'>;
      readonly previewToken: string;
      readonly expiresAtMs: number;
      readonly assets: readonly IMediaSharedAsset[];
    },
    checkpoint: () => void,
  ): Promise<string> {
    if (!this.secret || input.expiresAtMs <= this.now() || input.expiresAtMs > this.now() + 7 * 86400000
      || !input.assets.length || input.assets.length > 128
      || input.assets.some((one) => !isMediaTarget(one) || !Number.isSafeInteger(one.accessVersion) || one.accessVersion < 1 || typeof one.version !== 'string' || !one.version || !/^[a-f0-9]{64}$/.test(one.sha256))) {
      throw new IdentityError('INVALID_CONFIG');
    }
    const id = [...crypto.getRandomValues(new Uint8Array(32))].map((one) => one.toString(16).padStart(2, '0')).join('');
    const created = await new SqlContentManifest(this.db, this.now).createPreviewLeaseDirect(authority, {
      leaseId: id,
      projectId: this.projectId,
      pageResourceId: input.pageOwnership.resourceId,
      pageIncarnation: input.pageOwnership.incarnation,
      pageAccessVersion: input.pageOwnership.accessVersion,
      previewToken: input.previewToken,
      assets: input.assets,
      expiresAtMs: input.expiresAtMs,
    });
    if (!created.ok) {
      throw new IdentityError(created.code === 'FORBIDDEN' || created.code === 'NOT_FOUND' ? 'FORBIDDEN' : 'IDENTITY_UNAVAILABLE');
    }
    checkpoint();
    const token = await signToken({ type: 'mosetta.media.preview.v1', projectId: this.projectId, id, expiresAtMs: input.expiresAtMs }, this.secret);
    checkpoint();
    return token;
  }

  async read(token: string, asset: IMediaSavedRecord, ownership: IResourceOwnership): Promise<IResourceReadLease | null> {
    if (!this.secret || token.length > 2048) return null;
    const payload = await verifyToken(token, this.secret);
    if (!payload || payload.type !== 'mosetta.media.preview.v1' || payload.projectId !== this.projectId
      || typeof payload.id !== 'string' || !/^[a-f0-9]{64}$/.test(payload.id)
      || !Number.isSafeInteger(payload.expiresAtMs) || (payload.expiresAtMs as number) <= this.now()) {
      return null;
    }
    const expiresAtMs = payload.expiresAtMs as number;
    const checkpoint = () => {
      if (this.now() >= expiresAtMs) throw new IdentityError('FORBIDDEN');
    };
    const confirm = async () => {
      checkpoint();
      const result = await this.db.prepare(`SELECT 1 AS allowed FROM media_preview_leases l
JOIN projects p ON p.id=l.project_id
JOIN project_resource_catalogues c ON c.project_id=p.id
JOIN resource_ownership r ON r.project_id=p.id
JOIN media_saved_resources s ON s.project_id=p.id AND s.resource_id=r.resource_id AND s.incarnation=r.incarnation
WHERE l.id=? AND l.project_id=? AND l.expires_at_ms=? AND p.status='active' AND c.source_key=? AND c.source_generation=?
AND r.resource_id=? AND r.incarnation=? AND r.access_version=? AND r.state='live' AND r.kind='media'
AND s.saved_version=? AND s.sha256=?
AND EXISTS(SELECT 1 FROM json_each(l.assets_json) a WHERE json_extract(a.value,'$.resourceId')=r.resource_id AND json_extract(a.value,'$.incarnation')=r.incarnation
AND json_extract(a.value,'$.accessVersion')=r.access_version AND json_extract(a.value,'$.version')=s.saved_version AND json_extract(a.value,'$.sha256')=s.sha256)`)
        .bind(payload.id, this.projectId, expiresAtMs, this.source.sourceKey, this.source.sourceGeneration, asset.resourceId, asset.incarnation, ownership.accessVersion, asset.savedVersion, asset.sha256)
        .first<{ allowed: number }>();
      checkpoint();
      if (result?.allowed !== 1) throw new IdentityError('FORBIDDEN');
    };
    try {
      await confirm();
      return { confirm, checkpoint };
    } catch (error) {
      if (error instanceof IdentityError && error.code === 'FORBIDDEN') return null;
      throw error;
    }
  }
}
