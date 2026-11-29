import { SingleDiToken } from '@mosetta/di';
import { ServerActionInvariantError } from '../errors';
import type { ICallerFetch } from './callerFetch';

// ---- headers and boundary constants ----
export const IDENTITY_HEADER = 'x-mosetta-identity';
export const PUBLISH_TARGET_HEADER = 'x-mosetta-publish-target';
export const SESSION_COOKIE = 'mosetta-session';
/** The explicit local developer profile owns this HttpOnly credential too. */
export const DEV_SESSION_COOKIE = 'mosetta_dev_content';
/** Reserved host-only cookies owned by the trusted identity boundary. */
export const IDENTITY_COOKIE_PREFIX = '__Host-mosetta-';
export const BROWSER_SESSION_COOKIE = `${IDENTITY_COOKIE_PREFIX}session`;
export const BLOCK_ORIGIN_HEADER = 'x-mosetta-block-origin';
export const BLOCK_HEADER = 'x-mosetta-block';
export const DRAFT_ACCESS_HEADER = 'x-mosetta-draft-access';
export const SERVICE_CALL_HEADER = 'x-mosetta-service-call';
export const BLOCK_GIVEN_HEADER = 'x-mosetta-block-given';
export const SITE_HEADER = 'x-mosetta-site';
/** The address route selected by the trusted host. */
export const ENDPOINT_HEADER = 'x-mosetta-endpoint';
export const DESCRIBE_HEADER = 'x-mosetta-describe';

const STRIPPED_CALLBACK_HEADERS: readonly string[] = [
  IDENTITY_HEADER,
  SITE_HEADER,
  SERVICE_CALL_HEADER,
  BLOCK_GIVEN_HEADER,
  BLOCK_HEADER,
  DRAFT_ACCESS_HEADER,
  ENDPOINT_HEADER,
  PUBLISH_TARGET_HEADER,
  'x-mosetta-project-access',
];

/** Base64url and safe JSON codecs shared by host-to-isolate header parsers. */
export class WireCodec {
  static toBase64Url(text: string): string {
    let binary = '';
    for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  static fromBase64Url(value: string): string {
    const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
    return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
  }

  static parseRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  }

  static parseBase64Json(header: string | null | undefined): Record<string, unknown> | null {
    if (!header) return null;
    try {
      return WireCodec.parseRecord(JSON.parse(WireCodec.fromBase64Url(header)));
    } catch {
      // fallback: malformed or non-base64url header is treated as absent
      return null;
    }
  }
}

/** what the host vouches for about the caller — the host's own words, unread by the framework */
export interface ICaller {
  readonly [claim: string]: unknown;
}

export const CALLER_TOKEN = new SingleDiToken<ICaller | null>('CALLER_TOKEN');

/** the block an action was called from, as the host read it from the page */
export interface IBlock {
  /** the page's name (a draft's page for a draft) */
  readonly page: string;
  /** the node's id on the page (`<prefab node>/<inner>` inside a prefab) */
  readonly node: string;
  /** the node's tile — a tile of the action's own palette, not always the action's own tile */
  readonly reference: string;
  /** the node's settings as stored: translation references stay references */
  readonly settings: Readonly<Record<string, unknown>>;
  /** read from a draft (an editor's preview), not from the page as published */
  readonly draft: boolean;
}

export const BLOCK_TOKEN = new SingleDiToken<IBlock | null>('BLOCK_TOKEN');

export interface ISiteWord {
  readonly origin: string;
  readonly code?: ISiteCode;
}

/** Public routing metadata for the site's code. It carries no credential. */
export interface ISiteCode {
  readonly api: string;
  readonly palette: string;
}

export interface ISiteCodeOfCall extends ISiteCode {
  fetch(path: string, init?: RequestInit): Promise<Response>;
}

/** Destination-bound callback capabilities. No transferable access token is exposed. */
export interface ISiteOfCall {
  readonly origin: string;
  readonly code: ISiteCodeOfCall | null;
  fetch(path: string, init?: RequestInit): Promise<Response>;
}

/** which address a request came to, as the runner read it from the published site */
export interface IEndpointCall {
  /** the address's name — the page it is kept as */
  readonly address: string;
  /** the route it answers, as its editors wrote it */
  readonly pattern: string;
  /** the route's parameters as this request filled them */
  readonly params: Readonly<Record<string, string | readonly string[]>>;
  /** the module's handler it is pointed at */
  readonly handler: string;
  /** the address's own settings, as published */
  readonly settings: Readonly<Record<string, unknown>>;
}

function parseSiteOrigin(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:')
      && !url.username
      && !url.password
      && value === url.origin
      ? url.origin
      : null;
  } catch {
    // fallback: invalid URL string is rejected as null origin
    return null;
  }
}

function parseSiteCode(rawCode: unknown): ISiteCode | null {
  const code = WireCodec.parseRecord(rawCode);
  if (!code) return null;
  const api = parseSiteOrigin(code.api);
  const validPalette = typeof code.palette === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(code.palette);
  const validKeys = Object.keys(code).every((key) => key === 'api' || key === 'palette');
  if (!api || !validPalette || !validKeys) return null;
  return { api, palette: code.palette as string };
}

/** Encodes and decodes trusted host context headers (caller, block, site, endpoint). */
export class HostContextCodec {
  static parseCaller(header: string | null | undefined): ICaller | null {
    if (!header) return null;
    try {
      return WireCodec.parseRecord(JSON.parse(header));
    } catch {
      // fallback: malformed caller header means anonymous request
      return null;
    }
  }

  static blockOrigin(pageOrigin: string | null | undefined, node: string | null | undefined): string | null {
    return pageOrigin && node ? `${pageOrigin}&${new URLSearchParams({ node }).toString()}` : null;
  }

  static encodeBlock(block: IBlock): string {
    return WireCodec.toBase64Url(JSON.stringify(block));
  }

  static parseBlock(header: string | null | undefined): IBlock | null {
    const raw = WireCodec.parseBase64Json(header);
    if (!raw || typeof raw.page !== 'string' || typeof raw.node !== 'string' || typeof raw.reference !== 'string') {
      return null;
    }
    const settings = WireCodec.parseRecord(raw.settings) ?? {};
    return { page: raw.page, node: raw.node, reference: raw.reference, settings, draft: raw.draft === true };
  }

  static encodeSite(site: ISiteWord): string {
    return WireCodec.toBase64Url(JSON.stringify(site));
  }

  static parseSite(header: string | null | undefined): ISiteWord | null {
    const raw = WireCodec.parseBase64Json(header);
    if (!raw) return null;
    const origin = parseSiteOrigin(raw.origin);
    const validKeys = Object.keys(raw).every((key) => key === 'origin' || key === 'code');
    if (!origin || !validKeys) return null;
    if (raw.code === undefined) return { origin };
    const code = parseSiteCode(raw.code);
    return code ? { origin, code } : null;
  }

  static siteOfRequest(request: Request, caller?: ICallerFetch | null): ISiteOfCall {
    const word = HostContextCodec.parseSite(request.headers.get(SITE_HEADER));
    const origin = word?.origin ?? new URL(request.url).origin;
    const send = (expected: string, path: string, init: RequestInit = {}): Promise<Response> => {
      const url = new URL(path, expected);
      if (url.origin !== expected) {
        throw new ServerActionInvariantError('SITE_CALLBACK_ORIGIN_MISMATCH', 'A site callback must stay on its declared origin', {
          status: 403,
          exposure: 'public',
        });
      }
      const headers = new Headers(init.headers);
      if (headers.has('authorization') || headers.has('cookie')) {
        throw new ServerActionInvariantError('SITE_CALLBACK_CREDENTIALS_FORBIDDEN', 'A site callback cannot replace its caller credentials', {
          status: 403,
          exposure: 'public',
        });
      }
      for (const name of STRIPPED_CALLBACK_HEADERS) headers.delete(name);
      const signal = init.signal ? AbortSignal.any([request.signal, init.signal]) : request.signal;
      const target = new Request(url, {
        ...init,
        headers,
        redirect: 'manual',
        signal,
        ...(init.body instanceof ReadableStream ? { duplex: 'half' } : {}),
      });
      return caller ? caller.fetch(target) : fetch(target);
    };
    return {
      origin,
      fetch: (path, init) => send(origin, path, init),
      code: word?.code ? { ...word.code, fetch: (path, init) => send(word.code!.api, path, init) } : null,
    };
  }

  static encodeEndpoint(call: IEndpointCall): string {
    return WireCodec.toBase64Url(JSON.stringify(call));
  }

  static parseEndpoint(header: string | null | undefined): IEndpointCall | null {
    const raw = WireCodec.parseBase64Json(header);
    if (!raw || typeof raw.address !== 'string' || typeof raw.pattern !== 'string' || typeof raw.handler !== 'string') {
      return null;
    }
    const params = (WireCodec.parseRecord(raw.params) ?? {}) as Readonly<Record<string, string | readonly string[]>>;
    const settings = WireCodec.parseRecord(raw.settings) ?? {};
    return { address: raw.address, pattern: raw.pattern, handler: raw.handler, params, settings };
  }
}

/** @deprecated Use HostContextCodec.parseCaller(...) instead. */
export function parseCaller(header: string | null | undefined): ICaller | null {
  return HostContextCodec.parseCaller(header);
}

/** @deprecated Use HostContextCodec.blockOrigin(...) instead. */
export function blockOrigin(pageOrigin: string | null | undefined, node: string | null | undefined): string | null {
  return HostContextCodec.blockOrigin(pageOrigin, node);
}

/** @deprecated Use HostContextCodec.encodeBlock(...) instead. */
export const encodeBlock = (block: IBlock): string => HostContextCodec.encodeBlock(block);

/** @deprecated Use HostContextCodec.parseBlock(...) instead. */
export function parseBlock(header: string | null | undefined): IBlock | null {
  return HostContextCodec.parseBlock(header);
}

/** @deprecated Use HostContextCodec.encodeSite(...) instead. */
export const encodeSite = (site: ISiteWord): string => HostContextCodec.encodeSite(site);

/** @deprecated Use HostContextCodec.parseSite(...) instead. */
export function parseSite(header: string | null | undefined): ISiteWord | null {
  return HostContextCodec.parseSite(header);
}

/** @deprecated Use HostContextCodec.siteOfRequest(...) instead. */
export function siteOfRequest(request: Request, caller?: ICallerFetch | null): ISiteOfCall {
  return HostContextCodec.siteOfRequest(request, caller);
}

/** @deprecated Use HostContextCodec.encodeEndpoint(...) instead. */
export const encodeEndpoint = (call: IEndpointCall): string => HostContextCodec.encodeEndpoint(call);

/** @deprecated Use HostContextCodec.parseEndpoint(...) instead. */
export function parseEndpoint(header: string | null | undefined): IEndpointCall | null {
  return HostContextCodec.parseEndpoint(header);
}
