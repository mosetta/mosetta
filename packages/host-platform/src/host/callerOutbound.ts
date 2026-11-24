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

function validate(props: ICallerOutboundProps): void {
  if (!props || !Array.isArray(props.destinations) || !props.destinations.length || props.destinations.length > 16
    || (props.credential === null ? props.expiresAtMs !== null
      : typeof props.credential !== 'string' || props.credential.length > 16_384
        || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(props.credential)
        || !Number.isSafeInteger(props.expiresAtMs) || props.expiresAtMs! < 0)
    || props.clientAddress != null && (typeof props.clientAddress !== 'string' || props.clientAddress.length > 128
      || !/^[0-9a-fA-F:.]+$/.test(props.clientAddress))) throw new IdentityError('INVALID_CONFIG');
  for (const destination of props.destinations as readonly ICallerDestination[]) {
    try {
      const origin = new URL(destination.origin);
      if (!['https:', 'http:'].includes(origin.protocol) || origin.origin !== destination.origin
        || !Array.isArray(destination.paths) || !destination.paths.length || destination.paths.length > 64
        || destination.paths.some((rule: ICallerDestination['paths'][number]) => typeof rule.path !== 'string' || !rule.path.startsWith('/')
          || new URL(rule.path, origin).origin !== origin.origin || new URL(rule.path, origin).pathname !== rule.path
          || new URL(rule.path, origin).search !== '' || new URL(rule.path, origin).hash !== ''
          || rule.prefix !== undefined && typeof rule.prefix !== 'boolean'
          || !Array.isArray(rule.methods) || !rule.methods.length || rule.methods.some((method: string) => !methods.has(method)))) {
        throw new Error('invalid callback destination');
      }
    } catch {
      throw new IdentityError('INVALID_CONFIG');
    }
  }
}

/** Used only inside a trusted entrypoint, before its private installation transport runs. */
export function callerOutboundRequest(
  request: Request,
  props: ICallerOutboundProps,
  now = Date.now(),
  clientIpHeader = 'cf-connecting-ip',
): Request | Response {
  validate(props);
  if (!Number.isSafeInteger(now) || now < 0) throw new IdentityError('INVALID_CONFIG');
  if (props.expiresAtMs !== null && props.expiresAtMs <= now) throw new IdentityError('INVALID_PASS');
  const url = new URL(request.url);
  const destination = props.destinations.find((one) => one.origin === url.origin);
  if (url.username || url.password || url.hash || request.headers.has('authorization') || request.headers.has('cookie')
    || !destination?.paths.some((rule) => rule.methods.includes(request.method)
      && (url.pathname === rule.path || rule.prefix === true && url.pathname.startsWith(rule.path.endsWith('/') ? rule.path : rule.path + '/')))) {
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
