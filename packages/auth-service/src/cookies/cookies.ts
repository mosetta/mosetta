export interface ICookieHeaderOptions {
  readonly domain?: string;
  readonly maxAge: number;
}

/** Portable cookie parsing and `Set-Cookie` formatting helpers. */
export class AuthCookies {
  /** Every value the request carries under `name` — a browser sends one per (domain, path) it holds. */
  static values(request: Request, name: string): string[] {
    const values: string[] = [];
    for (const part of (request.headers.get('cookie') ?? '').split(';')) {
      const [key, ...rest] = part.trim().split('=');
      if (key !== name) continue;
      try {
        values.push(decodeURIComponent(rest.join('=')));
      } catch {
        // safe: malformed percent-encoding from unrelated or corrupted cookies is ignored
      }
    }
    return values;
  }

  static value(request: Request, name: string): string | null {
    return AuthCookies.values(request, name)[0] ?? null;
  }

  /** A Set-Cookie value; `domain` puts the cookie on the parent domain so every project host sees it. */
  static header(name: string, value: string, opts: ICookieHeaderOptions): string {
    return `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${opts.maxAge}; HttpOnly; Secure; SameSite=Lax${opts.domain ? `; Domain=${opts.domain}` : ''}`;
  }
}

/** @deprecated Use `AuthCookies.values(request, name)` instead. */
export function cookieValues(request: Request, name: string): string[] {
  return AuthCookies.values(request, name);
}

/** @deprecated Use `AuthCookies.value(request, name)` instead. */
export function cookieValue(request: Request, name: string): string | null {
  return AuthCookies.value(request, name);
}

/** @deprecated Use `AuthCookies.header(name, value, opts)` instead. */
export function cookieHeader(name: string, value: string, opts: ICookieHeaderOptions): string {
  return AuthCookies.header(name, value, opts);
}
