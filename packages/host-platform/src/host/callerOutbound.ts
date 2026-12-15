import type { IRootSourceAdmission } from '../bridges/sourcePolicyPort';
import { IdentityError } from '@mosetta/identity';
import { BLOCK_GIVEN_HEADER, BLOCK_HEADER, BLOCK_ORIGIN_HEADER, DRAFT_ACCESS_HEADER, ENDPOINT_HEADER,
  IDENTITY_HEADER, PUBLISH_TARGET_HEADER, SERVICE_CALL_HEADER, SITE_HEADER } from '@mosetta/server-action/core';
import type { ICallerFetch } from '@mosetta/server-action/core';
import type { IHostContext } from '@mosetta/server/storeCapability';

export interface ICallerDestination {
  readonly origin: string;
  readonly paths: readonly {
    readonly path: string;
    readonly prefix?: boolean;
    readonly methods: readonly string[];
  }[];
}

/** Private WorkerEntrypoint props, never module data, HTTP metadata or cached WorkerCode. */
export interface ICallerOutboundProps {
  readonly binding?: import('./paletteService').IPaletteInvocation;
  /** Administrative requests must stay in the local host or its API binding. */
  readonly localOnly?: boolean;
  readonly credential: string | null;
  readonly content?: IRootSourceAdmission;
  readonly expiresAtMs: number | null;
  readonly destinations: readonly ICallerDestination[];
  /** Original network admission metadata, supplied only by the trusted host. */
  readonly clientAddress?: string | null;
}

const stripped = [IDENTITY_HEADER, SERVICE_CALL_HEADER, SITE_HEADER, BLOCK_GIVEN_HEADER, BLOCK_HEADER,
  BLOCK_ORIGIN_HEADER, DRAFT_ACCESS_HEADER, ENDPOINT_HEADER, PUBLISH_TARGET_HEADER,
  'x-mosetta-project-access', 'x-mosetta-vouched', 'x-mosetta-service-site', 'x-mosetta-service-person',
  'x-mosetta-service-block', 'x-mosetta-service-code', 'cf-connecting-ip', 'x-forwarded-for', 'x-real-ip'];
const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

function isValidCredential(credential: string | null, expiresAtMs: number | null): boolean {
  if (credential === null) return expiresAtMs === null;
  if (typeof credential !== 'string' || credential.length > 16_384) return false;
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(credential)) return false;
  return Number.isSafeInteger(expiresAtMs) && (expiresAtMs ?? -1) >= 0;
}

function isValidClientAddress(address: string | null | undefined): boolean {
  if (address == null) return true;
  return typeof address === 'string' && address.length <= 128 && /^[0-9a-fA-F:.]+$/.test(address);
}

function isValidPathRule(origin: URL, rule: ICallerDestination['paths'][number]): boolean {
  if (typeof rule.path !== 'string' || !rule.path.startsWith('/')) return false;
  const resolved = new URL(rule.path, origin);
  if (resolved.origin !== origin.origin || resolved.pathname !== rule.path || resolved.search !== '' || resolved.hash !== '') {
    return false;
  }
  if (rule.prefix !== undefined && typeof rule.prefix !== 'boolean') return false;
  return Array.isArray(rule.methods) && rule.methods.length > 0 && rule.methods.every((method) => methods.has(method));
}

function validateDestination(destination: ICallerDestination): void {
  try {
    const origin = new URL(destination.origin);
    const validOrigin = (origin.protocol === 'https:' || origin.protocol === 'http:') && origin.origin === destination.origin;
    const validPaths = Array.isArray(destination.paths) && destination.paths.length > 0 && destination.paths.length <= 64
      && destination.paths.every((rule) => isValidPathRule(origin, rule));
    if (!validOrigin || !validPaths) throw new IdentityError('INVALID_CONFIG');
  } catch {
    throw new IdentityError('INVALID_CONFIG');
  }
}

function validate(props: ICallerOutboundProps): void {
  if (!props || !Array.isArray(props.destinations) || !props.destinations.length || props.destinations.length > 16
    || !isValidCredential(props.credential, props.expiresAtMs) || !isValidClientAddress(props.clientAddress)) {
    throw new IdentityError('INVALID_CONFIG');
  }
  for (const destination of props.destinations) validateDestination(destination);
}

function isDestinationAllowed(url: URL, method: string, destinations: readonly ICallerDestination[]): boolean {
  const destination = destinations.find((one) => one.origin === url.origin);
  if (!destination) return false;
  return destination.paths.some((rule) => rule.methods.includes(method)
    && (url.pathname === rule.path || rule.prefix === true && url.pathname.startsWith(rule.path.endsWith('/') ? rule.path : rule.path + '/')));
}

function hasForbiddenRequestParts(url: URL, request: Request): boolean {
  return Boolean(url.username || url.password || url.hash || request.headers.has('authorization') || request.headers.has('cookie'));
}

/** Used only inside a trusted entrypoint, before its private installation transport runs. */
export function callerOutboundRequest(
  ...args: [request: Request, props: ICallerOutboundProps, now?: number, clientIpHeader?: string]
): Request | Response {
  const [request, props, now = Date.now(), clientIpHeader = 'cf-connecting-ip'] = args;
  validate(props);
  if (!Number.isSafeInteger(now) || now < 0) throw new IdentityError('INVALID_CONFIG');
  if (props.expiresAtMs !== null && props.expiresAtMs <= now) throw new IdentityError('INVALID_PASS');
  const url = new URL(request.url);
  if (hasForbiddenRequestParts(url, request) || !isDestinationAllowed(url, request.method, props.destinations)) {
    throw new IdentityError('FORBIDDEN');
  }
  const headers = new Headers(request.headers);
  for (const name of stripped) headers.delete(name);
  headers.delete(clientIpHeader);
  if (props.credential !== null) headers.set('authorization', 'Bearer ' + props.credential);
  if (props.clientAddress) headers.set(clientIpHeader, props.clientAddress);
  return new Request(request, { headers, redirect: 'manual' });
}

/** Only a Fetcher entrypoint crosses Worker Loader props; generic RpcTarget references cannot. */
export function callerOutboundThrough(ctx: IHostContext | undefined, props: ICallerOutboundProps): ICallerFetch | null {
  validate(props);
  const entrypoint = ctx?.exports?.CallerOutbound as ((options: { props: ICallerOutboundProps }) => ICallerFetch) | undefined;
  return typeof entrypoint === 'function' ? entrypoint({ props }) : null;
}
