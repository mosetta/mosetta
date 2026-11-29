const ADDRESS_MAX = 32;

/** Derives a suggested mosetta subdomain slug from a user-entered site URL or hostname. */
export class StartAddress {
  static fromInput(typed: string): string {
    let host = typed.trim().toLowerCase();
    if (!host) return '';
    try {
      host = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(host) ? host : `https://${host}`).hostname;
    } catch {
      // safe: unparseable address drafts simply yield no subdomain suggestion yet
      return '';
    }
    const labels = host.replace(/^www\./, '').split('.').filter(Boolean);
    const name = labels.length > 1 ? labels.slice(0, -1).join('-') : (labels[0] ?? '');
    return name
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, ADDRESS_MAX)
      .replace(/-+$/, '');
  }
}

/** @deprecated Use `StartAddress.fromInput(typed)` instead. */
export function addressFrom(typed: string): string {
  return StartAddress.fromInput(typed);
}
