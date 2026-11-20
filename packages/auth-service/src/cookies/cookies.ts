/** Every value the request carries under `name` — a browser sends one per (domain, path) it holds. */
export function cookieValues(request: Request, name: string): string[] {
  const values: string[] = [];
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key !== name) continue;
    try {
      values.push(decodeURIComponent(rest.join('=')));
    } catch { /* not ours to read */ }
  }
  return values;
}

export function cookieValue(request: Request, name: string): string | null {
  return cookieValues(request, name)[0] ?? null;
}

/** A Set-Cookie value; `domain` puts the cookie on the parent domain so every project host sees it. */
export function cookieHeader(name: string, value: string, opts: { domain?: string; maxAge: number }): string {
  return `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${opts.maxAge}; HttpOnly; Secure; SameSite=Lax${opts.domain ? `; Domain=${opts.domain}` : ''}`;
}
