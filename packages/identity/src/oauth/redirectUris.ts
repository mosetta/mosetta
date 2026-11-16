import { AccessPassPolicy } from '../access/policy';

/** Exact redirect strings are retained for binding; validation never fetches the destination. */
export class IdentityRedirects {
  static valid(value: unknown): value is string {
    if (!AccessPassPolicy.text(value, 2048)) return false;
    try {
      const url = new URL(value);
      return !url.username && !url.password && !url.hash && (url.protocol === 'https:'
        || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
    } catch {
      return false;
    }
  }
}
