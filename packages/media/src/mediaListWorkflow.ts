import { mediaReference } from '@mosetta/content/media';
import type { IMediaListInput, IMediaListItem, IMediaListResult } from '@mosetta/content/media';
import type { FixedCredentialStoreReadAuthority } from '@mosetta/host-platform/authorities';
import { SqlMediaListing } from '@mosetta/tenancy';
import type { IMediaListedRow } from '@mosetta/tenancy';
import { MediaAuthError, MediaRequestError } from './errors';
import type { MediaResourceGate } from './mediaResourceGate';

const SHA256_RE = /^[a-f0-9]{64}$/;
const STAMP_PREFIX_RE = /^[a-z0-9]+-(.+)$/;
const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 1000;

export interface IMediaListWorkflowConfig {
  readonly gate: MediaResourceGate;
  readonly reads?: () => Promise<FixedCredentialStoreReadAuthority>;
}

/** Extracts the readable filename from a canonical `media/YYYY/MM/<stamp>-<slug>.<ext>` key. */
export function mediaDisplayNameOf(finalKey: string): string {
  const leaf = finalKey.split('/').pop() || finalKey;
  const match = STAMP_PREFIX_RE.exec(leaf);
  return match ? match[1] : leaf;
}

function formatListedItem(row: IMediaListedRow): IMediaListItem {
  const reference = mediaReference({
    resourceId: row.asset.resourceId,
    incarnation: row.asset.incarnation,
  });
  const extras = {
    ...(row.published && row.publicUrl ? { publicUrl: row.publicUrl } : {}),
    ...(row.asset.width !== null ? { width: row.asset.width } : {}),
    ...(row.asset.height !== null ? { height: row.asset.height } : {}),
    ...(row.asset.aspectRatio !== null ? { aspectRatio: row.asset.aspectRatio } : {}),
    ...(row.asset.durationMs !== null ? { durationMs: row.asset.durationMs } : {}),
    ...(row.asset.thumbKey ? { thumbUrl: `${reference}?variant=thumb` } : {}),
  };
  return {
    resourceId: row.asset.resourceId,
    incarnation: row.asset.incarnation,
    reference,
    scopeId: row.ownership.scopeId ?? 'common',
    name: mediaDisplayNameOf(row.asset.finalKey),
    type: row.asset.type,
    size: row.asset.size,
    sha256: row.asset.sha256,
    published: row.published,
    ...extras,
  };
}

/** Lists caller-readable media assets in one project with O(1) SQL batch authorization. */
export class MediaListWorkflow {
  readonly #gate: MediaResourceGate;

  readonly #reads?: () => Promise<FixedCredentialStoreReadAuthority>;

  readonly #listing: SqlMediaListing;

  constructor(config: IMediaListWorkflowConfig) {
    this.#gate = config.gate;
    this.#reads = config.reads;
    this.#listing = new SqlMediaListing(config.gate.database);
  }

  async list(input: IMediaListInput = {}): Promise<IMediaListResult> {
    if (!this.#reads) {
      throw MediaAuthError.invalidPass('Media listing requires an authenticated caller');
    }
    const sha256 = this.#parseSha256(input?.sha256);
    const limit = this.#parseLimit(input?.limit);
    const rows = await this.#listing.listByProject(this.#gate.projectId, { sha256, limit });
    if (rows.length === 0) {
      // Still bind and verify the caller so unauthenticated or invalid passes never get a silent empty list.
      await this.#reads();
      return { items: [] };
    }
    const authority = await this.#reads();
    const allowed = await authority.confirmReadableBatch(rows.map((row) => row.ownership));
    const items: IMediaListItem[] = [];
    for (const row of rows) {
      if (!allowed.has(row.ownership.resourceId)) continue;
      items.push(formatListedItem(row));
    }
    return { items };
  }

  #parseSha256(raw: unknown): string | undefined {
    if (raw === undefined || raw === null || raw === '') return undefined;
    if (typeof raw !== 'string' || !SHA256_RE.test(raw)) {
      throw new MediaRequestError('Media list filter sha256 must be a 64-char lowercase hex digest');
    }
    return raw;
  }

  #parseLimit(raw: unknown): number {
    if (raw === undefined || raw === null) return DEFAULT_LIMIT;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > MAX_LIMIT) {
      throw new MediaRequestError(`Media list limit must be an integer between 1 and ${MAX_LIMIT}`);
    }
    return raw;
  }
}
