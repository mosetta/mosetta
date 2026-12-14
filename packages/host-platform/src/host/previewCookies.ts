import { cookieHeader } from '../tokens/tokens';

export const PREVIEW_TOKEN_RE = /^[A-Za-z0-9.-]{3,160}$/;
const PREVIEW_COOKIE_PREFIX = 'mosetta-preview.';
export const previewCookieOf = (previewToken: string): string => `${PREVIEW_COOKIE_PREFIX}${previewToken}`;

export function previewCookiesOf(request: Request): { previewToken: string; grant: string }[] {
  const held: { previewToken: string; grant: string }[] = [];
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (!key.startsWith(PREVIEW_COOKIE_PREFIX)) continue;
    const previewToken = key.slice(PREVIEW_COOKIE_PREFIX.length);
    if (!PREVIEW_TOKEN_RE.test(previewToken)) continue;
    try {
      held.push({ previewToken, grant: decodeURIComponent(rest.join('=')) });
    } catch {
      // safe: ignore malformed percent-encoding in foreign preview cookies
    }
  }
  return held;
}

// Preview grants share the request headers with the login cookie and the next signed URL.
// Keep the selected grant and the newest other previews that fit. Reopening an older link
// trades its signed grant again. Never evict session, look or foreign cookies.
const PREVIEW_COOKIE_BUDGET = 4096;

export function setPreviewCookie(headers: Headers, request: Request, selected: {
  readonly token: string;
  readonly key: string;
  readonly maxAge: number;
}): void {
  const { token, key, maxAge } = selected;
  const name = previewCookieOf(token);
  const bytes = (cookie: string, grant: string) => cookie.length + encodeURIComponent(grant).length + 3;
  let remaining = PREVIEW_COOKIE_BUDGET - bytes(name, key);
  const seen = new Set([name]);
  // Cookies with the same path normally arrive in creation order, oldest first.
  for (const { previewToken, grant } of previewCookiesOf(request).reverse()) {
    const other = previewCookieOf(previewToken);
    if (seen.has(other)) continue;
    seen.add(other);
    const size = bytes(other, grant);
    if (size <= remaining) remaining -= size;
    else headers.append('set-cookie', cookieHeader(other, '', { maxAge: 0 }));
  }
  headers.append('set-cookie', cookieHeader(name, key, { maxAge }));
}
