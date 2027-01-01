import { isValidPackageName, parseTileId } from '@mosetta/core/naming';
import { compareVersions } from '@mosetta/content/versions';
import { workbenchRolesOf } from '@mosetta/content/workbench';
import type { IServiceConnection } from '@mosetta/host-platform/host';
import { brandSecretSuffix } from './brandSecretKey';
import { GRANT_MAX } from './protocolTypes';
import { isValidServiceOrigin, isValidServiceProof } from './serviceOriginPolicy';
import type { IServiceOriginValidationOptions } from './serviceOriginPolicy';
import type {
  IInstallation,
  IServiceActionAddress,
  IServiceAsked,
  IServiceOffer,
  IServicePerson,
} from './protocolTypes';

const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]{1,40})?$/;
const LEGACY_SYSTEM_GRANTS = new Set(['@previews', '@media', '@code', '@repositories']);
const CAPABILITY_GRANTS = new Set([
  'content.read',
  'content.write',
  'media.read',
  'media.write',
  'previews.share',
  'code.read',
  'code.manage',
  'repositories.read',
  'database.read',
  'database.write',
  'actions.invoke',
]);
const CAPABILITY_LEGACY_ALIAS: Readonly<Record<string, string>> = Object.freeze({
  'media.read': '@media',
  'media.write': '@media',
  'code.read': '@code',
  'code.manage': '@code',
  'previews.share': '@previews',
  'repositories.read': '@repositories',
});
const TILE_GRANT_RE = /^[a-zA-Z0-9][A-Za-z0-9_.-]*(?:\/[a-zA-Z0-9][A-Za-z0-9_.-]*)*$/;
const ACTION_NAME_RE = /^[A-Za-z0-9_]+$/;
const SERVER_ACTION_PREFIX = '/api/server-action/';
const KEY_ID_RE = /^msi_(ins_[a-f0-9]{32})\.[A-Za-z0-9_-]{32,}$/;
const BEARER_KEY_RE = /^Bearer\s+(msi_\S+)$/i;

export const CONNECTION_SECRET_PREFIX = 'SERVICE_';
export const DECLINED_SECRET_PREFIX = 'NO_SERVICE_';

function isValidGrantEntry(entry: string): boolean {
  if (CAPABILITY_GRANTS.has(entry) || LEGACY_SYSTEM_GRANTS.has(entry)) return true;
  if (entry.startsWith('@')) {
    const first = entry.indexOf('/');
    if (first < 0 || LEGACY_SYSTEM_GRANTS.has(entry.slice(0, first))) return false;
    const second = entry.indexOf('/', first + 1);
    if (second < 0) return isValidPackageName(entry);
    const pkg = entry.slice(0, second);
    const tile = entry.slice(second + 1);
    return isValidPackageName(pkg) && TILE_GRANT_RE.test(tile) && tile.split('/').every((s) => s !== '.' && s !== '..');
  }
  const slash = entry.indexOf('/');
  if (slash < 0) return isValidPackageName(entry);
  const pkg = entry.slice(0, slash);
  const tile = entry.slice(slash + 1);
  return isValidPackageName(pkg) && TILE_GRANT_RE.test(tile) && tile.split('/').every((s) => s !== '.' && s !== '..');
}

function toHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Pure encoding, parsing, validation, and cryptographic helpers for the
 * cross-site services protocol.
 */
export class ServiceProtocolCodec {
  private static parseOfferEntry(service: Record<string, unknown>): IServiceOffer | null {
    const grant = ServiceProtocolCodec.grantOf(service.grant);
    if (
      !ServiceProtocolCodec.isValidBrand(service.brand)
      || !ServiceProtocolCodec.isValidVersion(service.version)
      || !grant
    ) {
      return null;
    }
    const roles = workbenchRolesOf(service.workbench);
    return {
      brand: service.brand,
      version: service.version,
      title: typeof service.title === 'string' ? service.title.slice(0, 200) : service.brand,
      ...(typeof service.description === 'string' ? { description: service.description.slice(0, 2000) } : {}),
      grant,
      ...(roles ? { workbench: roles } : {}),
    };
  }

  static actionOfPath(pathname: string): IServiceActionAddress | null {
    if (!pathname.startsWith(SERVER_ACTION_PREFIX)) return null;
    const rest = pathname.slice(SERVER_ACTION_PREFIX.length);
    const slash = rest.lastIndexOf('/');
    if (slash <= 0) return null;
    const fullId = rest.slice(0, slash);
    const action = rest.slice(slash + 1);
    if (!ACTION_NAME_RE.test(action)) return null;
    const parsed = parseTileId(fullId);
    if (!parsed || parsed.facet !== 'server' || parsed.version === 'live') return null;
    return { fullId, brand: parsed.pkg, tile: parsed.tile, action };
  }

  static grantAllows(grant: readonly string[], brand: string, tile: string): boolean {
    return grant.includes(brand) || grant.includes(`${brand}/${tile}`) || grant.includes('actions.invoke');
  }

  /** Checks whether a service grant includes a unified capability (with compatibility fallback for legacy `@door` entries). */
  static hasCapability(grant: readonly string[], capability: string): boolean {
    if (grant.includes(capability)) return true;
    const legacy = CAPABILITY_LEGACY_ALIAS[capability];
    return Boolean(legacy && grant.includes(legacy));
  }

  static grantOf(value: unknown): string[] | null {
    if (
      !Array.isArray(value)
      || value.length > GRANT_MAX
      || !value.every((entry): entry is string => typeof entry === 'string' && isValidGrantEntry(entry))
    ) {
      return null;
    }
    return [...new Set(value)];
  }

  static isValidOrigin(value: unknown, options?: IServiceOriginValidationOptions): value is string {
    return isValidServiceOrigin(value, options);
  }

  static isValidProof(value: unknown): value is string {
    return isValidServiceProof(value);
  }

  static isValidBrand(value: unknown): value is string {
    return typeof value === 'string' && isValidPackageName(value);
  }

  static isValidVersion(value: unknown): value is string {
    return typeof value === 'string' && VERSION_RE.test(value);
  }

  static personOf(value: unknown): IServicePerson | null {
    const raw = value as Partial<IServicePerson> | null;
    if (
      !raw
      || typeof raw !== 'object'
      || typeof raw.id !== 'string'
      || !raw.id
      || typeof raw.via !== 'string'
      || typeof raw.login !== 'string'
      || !raw.login
    ) {
      return null;
    }
    return {
      id: raw.id.slice(0, 100),
      via: raw.via.slice(0, 40),
      login: raw.login.slice(0, 100),
      ...(typeof raw.email === 'string' ? { email: raw.email.slice(0, 200) } : {}),
    };
  }

  static connectionOf(raw: string | null): IServiceConnection | null {
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<IServiceConnection>;
      const grant = ServiceProtocolCodec.grantOf(parsed.grant);
      if (
        typeof parsed.brand !== 'string'
        || typeof parsed.publisher !== 'string'
        || typeof parsed.installation !== 'string'
        || typeof parsed.key !== 'string'
        || !grant
      ) {
        return null;
      }
      const roles = workbenchRolesOf(parsed.workbench);
      return {
        brand: parsed.brand,
        publisher: parsed.publisher,
        installation: parsed.installation,
        key: parsed.key,
        version: String(parsed.version ?? ''),
        grant,
        at: String(parsed.at ?? ''),
        by: String(parsed.by ?? ''),
        ...(roles ? { workbench: roles } : {}),
      };
    } catch {
      // fallback: malformed sealed JSON entry is treated as absent rather than crashing lookup
      return null;
    }
  }

  static offersIn(listed: { readonly services?: unknown }): IServiceOffer[] {
    if (!Array.isArray(listed.services)) return [];
    const offers: IServiceOffer[] = [];
    for (const entry of listed.services as Record<string, unknown>[]) {
      if (!entry || typeof entry !== 'object') continue;
      const offer = ServiceProtocolCodec.parseOfferEntry(entry);
      if (offer) offers.push(offer);
    }
    return offers;
  }

  static sameAsked(a: IServiceAsked, b: Partial<IServiceAsked>): boolean {
    return a.publisher === b.publisher
      && a.brand === b.brand
      && a.version === b.version
      && Array.isArray(b.grant)
      && a.grant.length === b.grant.length
      && a.grant.every((item, index) => b.grant?.[index] === item);
  }

  static olderThan(a: string, b: string): boolean {
    return compareVersions(a, b) < 0;
  }

  static proofAudience(hostname: string): string {
    return `service-proof:${hostname.toLowerCase()}`;
  }

  static keyOfRequest(request: Request): string | null {
    return BEARER_KEY_RE.exec(request.headers.get('authorization') ?? '')?.[1] ?? null;
  }

  static installationIdOfKey(key: string): string | null {
    return KEY_ID_RE.exec(key)?.[1] ?? null;
  }

  static async hashKey(key: string): Promise<string> {
    return toHex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)));
  }

  static randomSecret(): string {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    return btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  }

  static secondsOf(now: Date): number {
    return Math.floor(now.getTime() / 1000);
  }

  static jsonResponse(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      },
    });
  }

  static refusalResponse(status: number, code: string, message?: string): Response {
    return ServiceProtocolCodec.jsonResponse(status, {
      error: { code, ...(message ? { message } : {}) },
    });
  }

  static shownInstallation(installation: IInstallation): Omit<IInstallation, 'keyHash'> {
    const { keyHash: _hash, ...shown } = installation;
    return shown;
  }

  static brandSecretName(brand: string): string {
    return `${CONNECTION_SECRET_PREFIX}${brandSecretSuffix(brand)}`;
  }

  static declinedSecretName(brand: string): string {
    return `${DECLINED_SECRET_PREFIX}${brandSecretSuffix(brand)}`;
  }

  static async grantedListing(response: Response, grant: readonly string[]): Promise<Response> {
    if (!response.ok) return response;
    const listed = await response.json().catch(() => null) as { modules?: { module?: unknown }[] } | null;
    const modules = (listed?.modules ?? []).filter((entry) => {
      const parsed = typeof entry.module === 'string' ? parseTileId(entry.module) : null;
      return parsed && parsed.facet === 'server'
        ? ServiceProtocolCodec.grantAllows(grant, parsed.pkg, parsed.tile)
        : false;
    });
    return ServiceProtocolCodec.jsonResponse(200, { ...listed, modules });
  }
}
