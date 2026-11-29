import type { IIdentityPerson } from './server/identityService';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export interface IAllowedUrlOptions {
  readonly requireText?: boolean;
  readonly allowSearch?: boolean;
  readonly allowHash?: boolean;
  readonly requireRootPath?: boolean;
}

/** Shared structural and URL predicates used across identity validators. */
export class IdentityValidation {
  static isPlainObject(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  static hasOnlyKeys(value: object, allowed: readonly string[]): boolean {
    return !Object.keys(value).some((key) => !allowed.includes(key));
  }

  static isSafeIntInRange(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
  }

  static isText(value: unknown, max = 200): value is string {
    // eslint-disable-next-line no-control-regex
    return typeof value === 'string' && !!value && value.length <= max && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
  }

  private static matchesUrlConstraints(url: URL, options: IAllowedUrlOptions): boolean {
    const allowedScheme = url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname));
    if (!allowedScheme || url.username || url.password) return false;
    if (!options.allowSearch && url.search) return false;
    if (!options.allowHash && url.hash) return false;
    return !options.requireRootPath || url.pathname === '/';
  }

  static parseAllowedUrl(value: unknown, options: IAllowedUrlOptions = {}): URL | null {
    const requireText = options.requireText ?? true;
    if (typeof value !== 'string' || (requireText && !IdentityValidation.isText(value, 2048))) return null;
    try {
      const url = new URL(value);
      return IdentityValidation.matchesUrlConstraints(url, options) ? url : null;
    } catch {
      // safe: malformed URL input fails validation closed
      return null;
    }
  }

  static extractPerson(value: unknown, expectedId: string): IIdentityPerson | null {
    if (!IdentityValidation.isPlainObject(value)) return null;
    if (value.id !== expectedId || !IdentityValidation.isText(value.login, 512) || !IdentityValidation.isText(value.via, 2048)) return null;
    return { id: value.id, login: value.login, via: value.via };
  }

  static evictOldestIfFull<K, V>(map: Map<K, V>, maxEntries: number): void {
    if (map.size < maxEntries) return;
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
}
