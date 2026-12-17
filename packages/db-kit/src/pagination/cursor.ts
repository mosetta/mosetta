import { ActionErrors } from '../errors/actionErrors';

const DEFAULT_PAGE_LIMIT = 50;
const DEFAULT_MAX_PAGE_LIMIT = 200;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

/** Optional bounds for clamping a requested page size. */
export interface IPageLimitBounds {
  readonly defaultLimit?: number;
  readonly maxLimit?: number;
}

/** Standard result shape returned by cursor-paginated queries. */
export interface ICursorPage<TItem> {
  readonly items: readonly TItem[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
}

/** Arguments passed to the page-fetching callback (`limit` is already `effectiveLimit + 1`). */
export interface ICursorFetchArgs<TCursor> {
  readonly cursor: TCursor | null;
  readonly limit: number;
}

/** Options for `paginateCursor()`. */
export interface IPaginateCursorOptions<TItem, TCursor> extends IPageLimitBounds {
  readonly cursor?: string | null;
  readonly limit?: number;
  readonly cursorOf: (item: TItem) => TCursor;
  readonly fetch: (args: ICursorFetchArgs<TCursor>) => Promise<readonly TItem[]>;
  readonly validateCursor?: (value: unknown) => value is TCursor;
}

/** Clamps a caller-supplied page size into `[1, maxLimit]` without throwing. */
export function clampPageLimit(limit: number | undefined, bounds?: IPageLimitBounds): number {
  const maxRaw = bounds?.maxLimit ?? DEFAULT_MAX_PAGE_LIMIT;
  const maxLimit = Number.isFinite(maxRaw) && maxRaw >= 1 ? Math.floor(maxRaw) : DEFAULT_MAX_PAGE_LIMIT;
  const defRaw = bounds?.defaultLimit ?? DEFAULT_PAGE_LIMIT;
  const defaultLimit = Number.isFinite(defRaw) && defRaw >= 1
    ? Math.min(Math.floor(defRaw), maxLimit)
    : Math.min(DEFAULT_PAGE_LIMIT, maxLimit);
  if (limit === undefined || !Number.isFinite(limit)) return defaultLimit;
  const floored = Math.floor(limit);
  if (floored < 1) return 1;
  return Math.min(floored, maxLimit);
}

/** Encodes an arbitrary JSON-serializable cursor value into a portable UTF-8 base64url token. */
export function encodeCursor<TCursor>(value: TCursor): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** Decodes a base64url cursor token and rejects malformed or invalid payloads with `400`. */
export function decodeCursor<TCursor>(
  token: string,
  validate?: (value: unknown) => value is TCursor,
): TCursor {
  if (!token || !BASE64URL_RE.test(token)) {
    throw ActionErrors.badRequest('INVALID_CURSOR', 'Pagination cursor is invalid.');
  }
  const padded = token.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (token.length % 4)) % 4);
  let parsed: unknown;
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    parsed = JSON.parse(json) as unknown;
  } catch {
    throw ActionErrors.badRequest('INVALID_CURSOR', 'Pagination cursor is invalid.');
  }
  if (validate && !validate(parsed)) {
    throw ActionErrors.badRequest('INVALID_CURSOR', 'Pagination cursor is invalid.');
  }
  return parsed as TCursor;
}

/**
 * Executes standard `limit + 1` cursor pagination with opaque base64url cursors and zero `OFFSET`.
 */
export async function paginateCursor<TItem, TCursor>(
  options: IPaginateCursorOptions<TItem, TCursor>,
): Promise<ICursorPage<TItem>> {
  const effectiveLimit = clampPageLimit(options.limit, {
    defaultLimit: options.defaultLimit,
    maxLimit: options.maxLimit,
  });
  const decodedCursor = options.cursor ? decodeCursor<TCursor>(options.cursor, options.validateCursor) : null;
  const rows = await options.fetch({ cursor: decodedCursor, limit: effectiveLimit + 1 });
  const hasMore = rows.length > effectiveLimit;
  const items = hasMore ? rows.slice(0, effectiveLimit) : rows;
  const nextCursor = hasMore && items.length > 0
    ? encodeCursor(options.cursorOf(items[items.length - 1]))
    : null;
  return { items, nextCursor, hasMore };
}
