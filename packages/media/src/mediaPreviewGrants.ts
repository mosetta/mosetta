import { isMediaTarget } from '@mosetta/content/media';
import type { IResourceReadLease } from '@mosetta/host-platform/authorities';
import { signToken, verifyToken } from '@mosetta/host-platform/tokens';
import { SqlContentManifest } from '@mosetta/tenancy';
import type { IMediaSavedRecord, IResourceAuthorityCheck, IResourceOwnership, ISqlDatabase } from '@mosetta/tenancy';
import { MediaAuthError, MediaConfigError, MediaErrorMapper, MediaUnavailableError } from './errors';
import { MediaValidator } from './mediaValidation';
import { MediaDigestCalculator } from './streamDigests';

export interface IMediaSharedAsset {
  readonly resourceId: string;
  readonly incarnation: string;
  readonly accessVersion: number;
  readonly version: string;
  readonly sha256: string;
}

export interface IMediaPreviewSource {
  readonly sourceKey: string;
  readonly sourceGeneration: number;
}

export interface IMediaPreviewGrantsOptions {
  readonly database: ISqlDatabase;
  readonly projectId: string;
  readonly secret: string;
  readonly source: IMediaPreviewSource;
  readonly now?: () => number;
}

export interface IMediaPreviewLeaseInput {
  readonly pageOwnership: Pick<IResourceOwnership, 'resourceId' | 'incarnation' | 'accessVersion'>;
  readonly previewToken: string;
  readonly expiresAtMs: number;
  readonly assets: readonly IMediaSharedAsset[];
}

export type TMediaPreviewGrantsArgs = [
  db: ISqlDatabase,
  projectId: string,
  secret: string,
  source: IMediaPreviewSource,
  now?: () => number,
];

const PREVIEW_TOKEN_TYPE = 'mosetta.media.preview.v1';
const MAX_SHARED_ASSETS = 128;
const MAX_GRANT_TOKEN_LENGTH = 2048;

const VERIFY_PREVIEW_LEASE_SQL = `SELECT 1 AS allowed FROM media_preview_leases l
JOIN projects p ON p.id=l.project_id
JOIN project_resource_catalogues c ON c.project_id=p.id
JOIN resource_ownership r ON r.project_id=p.id
JOIN media_saved_resources s ON s.project_id=p.id AND s.resource_id=r.resource_id AND s.incarnation=r.incarnation
WHERE l.id=? AND l.project_id=? AND l.expires_at_ms=? AND p.status='active' AND c.source_key=? AND c.source_generation=?
AND r.resource_id=? AND r.incarnation=? AND r.access_version=? AND r.state='live' AND r.kind='media'
AND s.saved_version=? AND s.sha256=?
AND EXISTS(SELECT 1 FROM json_each(l.assets_json) a WHERE json_extract(a.value,'$.resourceId')=r.resource_id AND json_extract(a.value,'$.incarnation')=r.incarnation
AND json_extract(a.value,'$.accessVersion')=r.access_version AND json_extract(a.value,'$.version')=s.saved_version AND json_extract(a.value,'$.sha256')=s.sha256)`;

function isPreviewGrantsOptions(
  value: IMediaPreviewGrantsOptions | ISqlDatabase,
): value is IMediaPreviewGrantsOptions {
  return 'database' in value && 'projectId' in value && 'secret' in value && 'source' in value;
}

function isValidSharedAsset(asset: IMediaSharedAsset): boolean {
  return isMediaTarget(asset)
    && Number.isSafeInteger(asset.accessVersion)
    && asset.accessVersion >= 1
    && typeof asset.version === 'string'
    && asset.version.length > 0
    && MediaValidator.isSha256Hex(asset.sha256);
}

/** Explicit technical read transfer, separate from every human identity/session protocol. */
export class MediaPreviewGrants {
  readonly #db: ISqlDatabase;

  readonly #projectId: string;

  readonly #secret: string;

  readonly #source: IMediaPreviewSource;

  readonly #now: () => number;

  constructor(...args: [IMediaPreviewGrantsOptions] | TMediaPreviewGrantsArgs) {
    if (args.length === 1 && isPreviewGrantsOptions(args[0])) {
      const options = args[0];
      this.#db = options.database;
      this.#projectId = options.projectId;
      this.#secret = options.secret;
      this.#source = options.source;
      this.#now = options.now ?? Date.now;
      return;
    }
    const [db, projectId, secret, source, now] = args as TMediaPreviewGrantsArgs;
    this.#db = db;
    this.#projectId = projectId;
    this.#secret = secret;
    this.#source = source;
    this.#now = now ?? Date.now;
  }

  async issueDirect(
    authority: IResourceAuthorityCheck,
    input: IMediaPreviewLeaseInput,
    checkpoint: () => void,
  ): Promise<string> {
    if (
      !this.#secret
      || !MediaValidator.isValidPreviewLifetime(input.expiresAtMs, this.#now())
      || input.assets.length === 0
      || input.assets.length > MAX_SHARED_ASSETS
      || input.assets.some((asset) => !isValidSharedAsset(asset))
    ) {
      throw new MediaConfigError('Preview media lease configuration or assets are invalid');
    }
    const id = MediaDigestCalculator.randomHex(32);
    const created = await new SqlContentManifest(this.#db, this.#now).createPreviewLeaseDirect(authority, {
      leaseId: id,
      projectId: this.#projectId,
      pageResourceId: input.pageOwnership.resourceId,
      pageIncarnation: input.pageOwnership.incarnation,
      pageAccessVersion: input.pageOwnership.accessVersion,
      previewToken: input.previewToken,
      assets: input.assets,
      expiresAtMs: input.expiresAtMs,
    });
    if (!created.ok) {
      if (created.code === 'FORBIDDEN' || created.code === 'NOT_FOUND') {
        throw MediaAuthError.forbidden('Preview lease creation was denied');
      }
      throw new MediaUnavailableError('Preview lease creation failed due to storage error');
    }
    checkpoint();
    const token = await signToken(
      { type: PREVIEW_TOKEN_TYPE, projectId: this.#projectId, id, expiresAtMs: input.expiresAtMs },
      this.#secret,
    );
    checkpoint();
    return token;
  }

  async read(
    token: string,
    asset: IMediaSavedRecord,
    ownership: IResourceOwnership,
  ): Promise<IResourceReadLease | null> {
    if (!this.#secret || token.length > MAX_GRANT_TOKEN_LENGTH) return null;
    const payload = await verifyToken(token, this.#secret);
    if (!this.#isValidTokenPayload(payload)) return null;
    const leaseId = payload.id;
    const expiresAtMs = payload.expiresAtMs;
    const checkpoint = (): void => {
      if (this.#now() >= expiresAtMs) {
        throw MediaAuthError.forbidden('Media preview lease has expired');
      }
    };
    const confirm = async (): Promise<void> => {
      checkpoint();
      const result = await this.#db
        .prepare(VERIFY_PREVIEW_LEASE_SQL)
        .bind(
          leaseId,
          this.#projectId,
          expiresAtMs,
          this.#source.sourceKey,
          this.#source.sourceGeneration,
          asset.resourceId,
          asset.incarnation,
          ownership.accessVersion,
          asset.savedVersion,
          asset.sha256,
        )
        .first<{ readonly allowed: number }>();
      checkpoint();
      if (result?.allowed !== 1) {
        throw MediaAuthError.forbidden('Media preview lease does not authorize this asset');
      }
    };
    try {
      await confirm();
      return { confirm, checkpoint };
    } catch (error) {
      if (MediaErrorMapper.isForbidden(error)) return null;
      throw error;
    }
  }

  #isValidTokenPayload(
    payload: Record<string, unknown> | null,
  ): payload is { readonly id: string; readonly expiresAtMs: number } {
    return Boolean(
      payload
      && payload.type === PREVIEW_TOKEN_TYPE
      && payload.projectId === this.#projectId
      && MediaValidator.isSha256Hex(payload.id)
      && typeof payload.expiresAtMs === 'number'
      && Number.isSafeInteger(payload.expiresAtMs)
      && payload.expiresAtMs > this.#now(),
    );
  }
}
