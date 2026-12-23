import { parseRoots } from '@mosetta/content';
import type {
  TContentKind,
  IContentMeta,
  IRootsEntry,
  ISiteManifestConfig,
  TPrefabType,
  TRevisionStatus,
} from '@mosetta/content';
import { SqlResourceOwnership } from '../sqlOwnership';
import type { IResourceOwnershipRow } from '../sqlOwnership';
import type { IContentDraftRecord, IContentEntityRecord, IContentPaletteOrigin, IContentVersionRecord } from './recordTypes';

export interface IHeadRow {
  project_id: string;
  revision: number;
  generation: string;
  config_json: string;
  icon_tag: string | null;
  icon_type: string | null;
  synced_revision: number;
  manifest_etag: string | null;
  updated_at_ms: number;
}

export interface IEntityJoinedRow extends IResourceOwnershipRow {
  entity_kind: TContentKind;
  entity_name: string;
  live_rev: number | null;
  next_rev: number;
  locked: number;
  entity_type: TPrefabType | null;
  entity_endpoint: 'handler' | 'action' | null;
  names_json: string | null;
  palette_origin_json: string | null;
  deleted: number;
}

export interface IVersionRow {
  resource_id: string;
  rev: number;
  status: TRevisionStatus;
  blob_key: string;
  blob_sha256: string;
  pattern: string | null;
  roots_entry_json: string | null;
  created_at_ms: number;
}

export interface IDraftRow {
  resource_id: string;
  draft_id: string;
  seq: number;
  base_rev: number | null;
  blob_key: string;
  blob_sha256: string;
  created_at: string | null;
  title: string | null;
  pattern: string | null;
  updated_at_ms: number;
}

export interface ILiveManifestRow {
  kind: TContentKind;
  name: string;
  live_rev: number;
  type: TPrefabType | null;
  endpoint: 'handler' | 'action' | null;
  blob_key: string;
  pattern: string | null;
  roots_entry_json: string | null;
}

/** Pure SQL row mappers and JSON metadata parsers for the content manifest control plane. */
export class ContentManifestMappers {
  static normalizeConfig(raw: unknown): ISiteManifestConfig {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const data = raw as Record<string, unknown>;
    const ignored = Array.isArray(data.ignoredQueryParams)
      ? data.ignoredQueryParams.filter((one): one is string => typeof one === 'string' && one.length > 0)
      : undefined;
    return {
      ...(data.languages !== undefined ? { languages: data.languages } : {}),
      ...(typeof data.namespace === 'string' || data.namespace === null ? { namespace: data.namespace } : {}),
      ...(ignored !== undefined ? { ignoredQueryParams: ignored } : {}),
    };
  }

  static parseConfigJson(json: string): ISiteManifestConfig {
    try {
      return ContentManifestMappers.normalizeConfig(JSON.parse(json) as unknown);
    } catch {
      // fallback: malformed stored config JSON falls back to an empty site config
      return {};
    }
  }

  static parseNamesJson(json: string | null): Readonly<Record<string, string>> | null {
    if (!json) return null;
    try {
      const raw = JSON.parse(json) as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof value === 'string') out[key] = value;
      }
      return Object.keys(out).length > 0 ? out : null;
    } catch {
      // fallback: malformed stored revision-title JSON is omitted rather than failing reads
      return null;
    }
  }

  static parseRootsEntryJson(json: string | null): IRootsEntry | null {
    if (!json) return null;
    try {
      const raw = JSON.parse(json) as unknown;
      const parsed = parseRoots({ pages: { entry: raw } });
      return parsed.pages.entry ?? null;
    } catch {
      // fallback: malformed roots entry JSON is ignored so reads stay resilient
      return null;
    }
  }

  static parseRawJson(json: string | null): unknown {
    if (!json) return undefined;
    try {
      return JSON.parse(json) as unknown;
    } catch {
      // fallback: malformed roots hint JSON is skipped during manifest assembly
      return undefined;
    }
  }

  static serializeRootsEntry(entry: IRootsEntry | null | undefined): string | null {
    if (entry === undefined || entry === null) return null;
    return JSON.stringify(entry);
  }

  static versionOf(row: IVersionRow): IContentVersionRecord {
    return {
      rev: row.rev,
      status: row.status,
      blobKey: row.blob_key,
      blobSha256: row.blob_sha256,
      pattern: row.pattern,
      rootsEntry: ContentManifestMappers.parseRootsEntryJson(row.roots_entry_json),
      createdAtMs: row.created_at_ms,
    };
  }

  static draftOf(row: IDraftRow): IContentDraftRecord {
    return {
      draftId: row.draft_id,
      seq: row.seq,
      baseRev: row.base_rev,
      blobKey: row.blob_key,
      blobSha256: row.blob_sha256,
      createdAt: row.created_at,
      title: row.title,
      pattern: row.pattern,
      updatedAtMs: row.updated_at_ms,
    };
  }

  static entityOf(
    row: IEntityJoinedRow,
    versions: readonly IContentVersionRecord[],
    drafts: readonly IContentDraftRecord[],
  ): IContentEntityRecord {
    const versionMap: Record<string, TRevisionStatus> = {};
    for (const version of versions) versionMap[String(version.rev)] = version.status;
    return { ...ContentManifestMappers.headerOf(row, versionMap), versions, drafts };
  }

  static headerOf(row: IEntityJoinedRow, versionMap: IContentMeta['versions']): Omit<IContentEntityRecord, 'versions' | 'drafts'> {
    const ownership = SqlResourceOwnership.of(row);
    const names = ContentManifestMappers.parseNamesJson(row.names_json);
    const locked = row.locked === 1;
    const paletteOrigin = row.palette_origin_json ? JSON.parse(row.palette_origin_json) as IContentPaletteOrigin : undefined;
    const meta: IContentMeta = {
      scopeId: ownership.scopeId ?? '',
      accessVersion: ownership.accessVersion,
      live: row.live_rev,
      versions: versionMap,
      ...(names ? { names } : {}),
      ...(row.entity_type ? { type: row.entity_type } : {}),
      ...(locked ? { locked: true } : {}),
      ...(row.entity_endpoint ? { endpoint: row.entity_endpoint } : {}),
    };
    return {
      ownership,
      kind: row.entity_kind,
      name: row.entity_name,
      liveRev: row.live_rev,
      nextRev: row.next_rev,
      locked,
      ...(paletteOrigin && (locked ? { paletteOrigin } : { detachedPrefabOrigin: paletteOrigin })),
      type: row.entity_type,
      endpoint: row.entity_endpoint,
      names,
      deleted: row.deleted === 1,
      meta,
    };
  }
}
