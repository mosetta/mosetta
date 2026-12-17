import { mediaReference } from '@mosetta/content/media';
import type {
  IMediaDocument,
  IMediaListedRow,
  IMediaMetadataMutation,
  IMediaPageCursor,
} from '@mosetta/tenancy';
import { DEFAULT_MEDIA_PAGE_LIMIT, MAX_MEDIA_PAGE_LIMIT } from '@mosetta/tenancy';
import { MediaRequestError } from './errors';

export interface IMediaUsage {
  kind: 'pages' | 'prefabs';
  scopeId: string;
  key: string;
  draft: boolean;
  draftId?: string;
  published: boolean;
}

export interface IUsageSummary {
  readonly usages: Map<string, IMediaUsage>;
  historical: boolean;
  inUse: boolean;
}

export interface IMediaListRequest {
  readonly limit: number;
  readonly cursor: IMediaPageCursor | null;
  readonly searchOffset: number;
  readonly query: string;
  readonly kind: 'image' | 'video' | null;
  readonly publication: 'published' | 'private' | null;
  readonly unused: boolean;
}

export interface IMediaLibraryItem {
  readonly resourceId: string;
  readonly incarnation: string;
  readonly originalName: string;
  readonly title: string;
  readonly description: string;
  readonly createdAt: number;
  readonly type: string;
  readonly size: number;
  readonly sha256: string;
  readonly reference: string;
  readonly scopeId: string | null;
  readonly name: string;
  readonly published: boolean;
  readonly publicUrl?: string;
  readonly width?: number;
  readonly height?: number;
  readonly aspectRatio?: number;
  readonly durationMs?: number;
  readonly thumbUrl?: string;
  readonly usages: readonly IMediaUsage[];
  readonly historical: boolean;
  readonly inUse: boolean;
}

const MAX_DIMENSION = 32_768;
const MAX_DURATION_MS = 24 * 60 * 60 * 1000;

export function encodePageCursor(cursor: IMediaPageCursor): string {
  return btoa(JSON.stringify({ c: cursor.createdAt, k: cursor.finalKey, id: cursor.resourceId }));
}

export function encodeSearchCursor(offset: number): string {
  return btoa(JSON.stringify({ o: offset }));
}

function parsePageCursor(parsed: Record<string, unknown>): IMediaPageCursor | null {
  if (typeof parsed.c !== 'number' || !Number.isFinite(parsed.c)) return null;
  if (typeof parsed.k !== 'string' || !parsed.k.length) return null;
  if (typeof parsed.id !== 'string' || !parsed.id.length) return null;
  return { createdAt: Math.trunc(parsed.c), finalKey: parsed.k, resourceId: parsed.id };
}

export function parseCursorInput(raw: unknown): { readonly page: IMediaPageCursor | null; readonly offset: number } {
  if (raw === undefined || raw === null || raw === '') return { page: null, offset: 0 };
  if (typeof raw !== 'string' || raw.length > 512) throw new MediaRequestError('Invalid media list cursor');
  try {
    const parsed = JSON.parse(atob(raw)) as Record<string, unknown>;
    if (typeof parsed.o === 'number' && Number.isInteger(parsed.o) && parsed.o >= 0) {
      return { page: null, offset: parsed.o };
    }
    const page = parsePageCursor(parsed);
    if (page) return { page, offset: 0 };
  } catch {
    // fallback: malformed base64/JSON cursor fails cleanly with 400 below
  }
  throw new MediaRequestError('Invalid media list cursor');
}

export function parseListRequest(input: Record<string, unknown>): IMediaListRequest {
  const rawLimit = input.limit;
  let limit = DEFAULT_MEDIA_PAGE_LIMIT;
  if (rawLimit !== undefined && rawLimit !== null) {
    if (typeof rawLimit !== 'number' || !Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > MAX_MEDIA_PAGE_LIMIT) {
      throw new MediaRequestError(`Media list limit must be an integer between 1 and ${MAX_MEDIA_PAGE_LIMIT}`);
    }
    limit = rawLimit;
  }
  const { page, offset } = parseCursorInput(input.cursor);
  const query = typeof input.query === 'string' ? input.query.trim().slice(0, 200) : '';
  const kind = input.kind === 'image' || input.kind === 'video' ? input.kind : null;
  const publication = input.publication === 'published' || input.publication === 'private' ? input.publication : null;
  const unused = input.unused === true;
  return { limit, cursor: page, searchOffset: offset, query, kind, publication, unused };
}

function readOptionalPositiveInt(value: unknown, max: number, label: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw new MediaRequestError(`Invalid media ${label}`);
  }
  return value;
}

function readOptionalDurationMs(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_DURATION_MS) {
    throw new MediaRequestError('Invalid media durationMs');
  }
  return Math.round(value);
}

export function parseMetadataInput(input: unknown): IMediaMetadataMutation {
  const raw = (input ?? {}) as Record<string, unknown>;
  const { title, description } = raw;
  if (typeof title !== 'string' || !title.trim() || title.length > 200
    || typeof description !== 'string' || description.length > 2000) {
    throw new MediaRequestError('Invalid media title or description');
  }
  const width = readOptionalPositiveInt(raw.width, MAX_DIMENSION, 'width');
  const height = readOptionalPositiveInt(raw.height, MAX_DIMENSION, 'height');
  const durationMs = readOptionalDurationMs(raw.durationMs);
  const aspectRatio = width && height ? Math.round((width / height) * 10_000) / 10_000 : undefined;
  return {
    title: title.trim(),
    description: description.trim(),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(aspectRatio !== undefined ? { aspectRatio } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

export function addDocumentUsage(summary: IUsageSummary, doc: IMediaDocument, visible: boolean): void {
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

export function formatLibraryItem(row: IMediaListedRow, summary: IUsageSummary): IMediaLibraryItem {
  const {
    resourceId, incarnation, originalName, title, description, createdAt, type, size, sha256,
    width, height, aspectRatio, durationMs, thumbKey,
  } = row.asset;
  const reference = mediaReference(row.asset);
  return {
    resourceId, incarnation, originalName, title, description, createdAt, type, size, sha256,
    reference,
    scopeId: row.ownership.scopeId,
    name: originalName,
    published: row.published,
    ...(row.publicUrl ? { publicUrl: row.publicUrl } : {}),
    ...(width !== null ? { width } : {}),
    ...(height !== null ? { height } : {}),
    ...(aspectRatio !== null ? { aspectRatio } : {}),
    ...(durationMs !== null ? { durationMs } : {}),
    ...(thumbKey ? { thumbUrl: `${reference}?variant=thumb` } : {}),
    usages: [...summary.usages.values()],
    historical: summary.historical,
    inUse: summary.inUse,
  };
}
