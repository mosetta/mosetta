import { IdentityValidation } from '../validation';

/** Exact redirect strings are retained for binding; validation never fetches the destination. */
export class IdentityRedirects {
  static valid(value: unknown): value is string {
    return IdentityValidation.parseAllowedUrl(value, { allowSearch: true }) !== null;
  }
}
