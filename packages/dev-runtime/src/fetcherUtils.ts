// Shared path validation, request normalization, and directory listing helpers for disk & memory fetchers.
export interface IDirEntry {
  readonly name: string;
  readonly type: 'file' | 'directory';
}

// eslint-disable-next-line no-control-regex
const UNSAFE_PATH_RE = /[\\\u0000-\u001f\u007f]/;
const TEXT_ENCODER = new TextEncoder();

/** Normalizes a string or Request plus optional RequestInit into a Request instance. */
export function toRequest(input: string | Request, init?: RequestInit): Request {
  return input instanceof Request
    ? (init ? new Request(input, init) : input)
    : new Request(input, init);
}

/** Checks a raw URL string for traversal segments, control characters, or invalid percent encoding. */
export function hasRawTraversal(rawUrl: string): boolean {
  const withoutFragment = rawUrl.split('#', 1)[0];
  const withoutQuery = withoutFragment.split('?', 1)[0];
  const schemeEnd = withoutQuery.indexOf('://');
  const pathStart = schemeEnd >= 0
    ? withoutQuery.indexOf('/', schemeEnd + 3)
    : withoutQuery.indexOf('/');
  if (pathStart < 0) return false;
  const rawPath = withoutQuery.slice(pathStart);
  if (UNSAFE_PATH_RE.test(rawPath)) return true;
  if (rawPath.split('/').some((segment) => segment === '.' || segment === '..')) return true;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    // safe: malformed percent-encoding is rejected as unsafe traversal.
    return true;
  }
  if (UNSAFE_PATH_RE.test(decoded)) return true;
  return decoded.split('/').some((segment) => segment === '.' || segment === '..');
}

/** Decodes a safe relative path from a fetcher request URL, returning `null` if unsafe. */
export function decodeRelPath(rawUrl: string, collapseSlashes = false): string | null {
  if (hasRawTraversal(rawUrl)) return null;
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(rawUrl).pathname);
  } catch {
    // safe: invalid URL or percent-encoding is rejected with 400 by caller.
    return null;
  }
  if (UNSAFE_PATH_RE.test(pathname)) return null;
  for (const segment of pathname.split('/')) {
    if (segment === '.' || segment === '..') return null;
  }
  const trimmed = pathname.replace(/^\/+/, '').replace(/\/+$/, '');
  return collapseSlashes ? trimmed.replace(/\/+/g, '/') : trimmed;
}

/** Serializes directory listing entries as a JSON GET/HEAD Response matching workerd's disk service. */
export function jsonListingResponse(entries: readonly IDirEntry[], method: string): Response {
  const listing = JSON.stringify(entries);
  const bytes = TEXT_ENCODER.encode(listing).byteLength;
  return new Response(method === 'HEAD' ? null : listing, {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(bytes),
    },
  });
}
