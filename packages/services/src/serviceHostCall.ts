import type { IHostCallbackIdentity } from '@mosetta/host-platform/host';
import { IdentityError } from '@mosetta/identity';
import type { IIdentityDelegatedAccess, IIdentityDelegationRequest, IIdentityRequestCaller } from '@mosetta/identity';
import { AccessPolicy, ProjectAccess } from '@mosetta/server-action/access';
import { IDENTITY_HEADER, SITE_HEADER, encodeSite } from '@mosetta/server-action/core';
import type { ICallerFetch } from '@mosetta/server-action/core';
import type { IExecutionTarget, IRequestExecution } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import {
  INSTALLATIONS_PATH,
  SERVICES_PATH,
  actionOfPath,
  connectDefaults,
  forwardToService,
  handleInstallations,
  handleServices,
  serviceBlockOf,
} from './protocol';
import type { IServiceConnections, IServicesHost } from './protocol';
import type { IServiceInvocationProps } from './serviceHost';
import { ConsumerServiceInvocation } from './serviceInvocation';
import type { IServiceInvocationPort, TServiceRun } from './serviceInvocation';

/** Configuration for `serviceCallFor`. */
export interface IServiceCallConfig {
  readonly projectId: string;
  readonly origin: string;
  readonly services: IServicesHost;
  readonly clientIp?: (request: Request) => string | undefined;
}

/** Optional flags for a single invocation of the `serviceCallFor` handler. */
export interface IServiceCallOptions {
  readonly defaultsBootstrap?: boolean;
}

interface IServiceDelegator {
  delegate(selection: IIdentityDelegationRequest): Promise<IIdentityDelegatedAccess>;
}

type TServiceEntry = (options: { props: IServiceInvocationProps }) => ICallerFetch;

const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_CREDENTIAL_LENGTH = 16_384;
const MAX_CLIENT_ADDRESS_LENGTH = 128;

export function serviceHostEntry(
  ctx: IHostContext | undefined,
  name: 'ServiceInvocation' | 'ServiceCallback',
): TServiceEntry | null {
  const value = ctx?.exports?.[name];
  return typeof value === 'function' ? value as TServiceEntry : null;
}

function isInvalidClientAddress(address: string | undefined): boolean {
  if (address === undefined) return false;
  return !address || address.length > MAX_CLIENT_ADDRESS_LENGTH || /[\r\n]/.test(address);
}

/** Validates private entrypoint props before trusting credentials, expiry, or client address. */
export function checkServiceInvocationProps(props: IServiceInvocationProps): void {
  if (
    !props
    || typeof props.credential !== 'string'
    || props.credential.length > MAX_CREDENTIAL_LENGTH
    || !JWT_RE.test(props.credential)
    || !Number.isSafeInteger(props.expiresAtMs)
    || props.expiresAtMs <= Date.now()
    || isInvalidClientAddress(props.clientAddress)
  ) {
    throw new IdentityError('INVALID_PASS');
  }
}

/** Installed on a consumer event; Root delegate preserves the selected parent's current/frozen floor. */
export function serviceConsumerOf(
  identity: IServiceDelegator,
  ctx: IHostContext | undefined,
  origin: string,
  projectId: string,
  connections: IServiceConnections,
  clientAddress?: string,
): IServiceInvocationPort | null {
  const invocation = serviceHostEntry(ctx, 'ServiceInvocation');
  if (!invocation) return null;
  return new ConsumerServiceInvocation(origin, projectId, connections, {
    dispatch: async (request, plan) => {
      const child = await identity.delegate({ via: 'service:' + plan.installation, projects: [{ projectId }] });
      const props: IServiceInvocationProps = {
        plan,
        credential: child.accessToken,
        expiresAtMs: child.expiresAt * 1000,
        ...(clientAddress ? { clientAddress } : {}),
      };
      checkServiceInvocationProps(props);
      return invocation({ props }).fetch(request);
    },
  });
}

/** Only handleInstallations' verified technical handshake may call this closure, never public HTTP claims. */
export function serviceInstallRun(
  run: TServiceRun,
  publisherOrigin: string,
  publisherId: string,
  resources?: (target: IExecutionTarget) => Promise<Pick<IRequestExecution, 'store' | 'secrets' | 'database'>>,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const url = new URL(request.url);
    const action = actionOfPath(url.pathname);
    if (url.origin !== publisherOrigin || !action || action.tile !== 'service' || action.action !== 'install' || request.method !== 'POST') {
      throw new IdentityError('FORBIDDEN');
    }
    const body: unknown = await request.clone().json();
    const consumer = body && typeof body === 'object' && 'consumer' in body ? body.consumer : null;
    if (typeof consumer !== 'string' || new URL(consumer).origin !== consumer || consumer === publisherOrigin) {
      throw new IdentityError('FORBIDDEN');
    }
    return run(request, async (selected, target) => {
      if (target.moduleId !== action.fullId || target.endpoint) throw new IdentityError('FORBIDDEN');
      const headers = new Headers(selected.headers);
      for (const name of ['authorization', 'cookie', IDENTITY_HEADER, SITE_HEADER]) headers.delete(name);
      headers.set(IDENTITY_HEADER, JSON.stringify({ via: 'service-install', site: consumer }));
      headers.set(SITE_HEADER, encodeSite({ origin: consumer }));
      return {
        ...(resources ? await resources(target) : {}),
        request: ProjectAccess.withContext(new Request(selected, { headers }), { projectId: publisherId, scopeIds: [] }),
        callerOutbound: null,
      };
    });
  };
}

async function readValidCaller(
  read: () => Promise<IIdentityRequestCaller | null>,
  projectId: string,
): Promise<IIdentityRequestCaller> {
  const caller = await read();
  if (!caller) throw new IdentityError('INVALID_PASS');
  if (caller.current.projectId !== projectId || !caller.current.may.length) {
    throw new IdentityError('FORBIDDEN');
  }
  return caller;
}

async function handleServicesEndpoint(input: {
  readonly request: Request;
  readonly url: URL;
  readonly host: IServicesHost;
  readonly identity: IHostCallbackIdentity;
  readonly projectId: string;
  readonly options?: IServiceCallOptions;
}): Promise<Response> {
  const { request, url, host, identity, projectId, options } = input;
  const readCaller = (): Promise<IIdentityRequestCaller | null> => (
    options?.defaultsBootstrap && request.method === 'GET' && identity.caller
      ? identity.caller()
      : identity.callbackCaller()
  );
  let caller = await readValidCaller(readCaller, projectId);
  const session = {
    sub: caller.person.id,
    via: caller.person.via,
    login: caller.person.login,
    iat: caller.proof.issuedAt,
    exp: caller.proof.expiresAt,
  };
  if (request.method === 'GET' && host.defaults?.length) {
    await connectDefaults(url, session, host.defaults, host);
    if (!caller.current.cacheable || caller.current.expiresAtMs <= Date.now()) {
      caller = await readValidCaller(readCaller, projectId);
    }
  }
  if (caller.proof.expiresAt * 1000 <= Date.now()) throw new IdentityError('INVALID_PASS');
  if (caller.current.cacheable && caller.current.expiresAtMs <= Date.now()) throw new IdentityError('IDENTITY_UNAVAILABLE');
  const mayChange = new AccessPolicy(projectId, caller.current.scopeIds).can(caller.current, 'services.manage', '*');
  if (request.method === 'GET' || !mayChange) return handleServices(request, host, session, mayChange);
  const mutation = await host.management?.human(request);
  if (!mutation) throw new IdentityError('INVALID_CONFIG');
  const response = await handleServices(request, { ...mutation.host, runAction: host.runAction }, session, true);
  if (response.ok) await mutation.finish();
  else await mutation.finish().catch(() => undefined);
  return response;
}

/** The host's one serviceCall attachment: public technical management or bounded private human handoff. */
export function serviceCallFor(
  identity: IHostCallbackIdentity,
  ctx: IHostContext | undefined,
  config: IServiceCallConfig,
): (request: Request, run: TServiceRun, options?: IServiceCallOptions) => Promise<Response | null> {
  return async (request, run, options) => {
    const { services, projectId, origin } = config;
    const url = new URL(request.url);
    if (url.origin !== origin) throw new IdentityError('FORBIDDEN');
    const host: IServicesHost = { ...services, runAction: serviceInstallRun(run, origin, projectId) };
    if (url.pathname === INSTALLATIONS_PATH || url.pathname.startsWith(INSTALLATIONS_PATH + '/')) {
      return handleInstallations(request, host);
    }
    if (url.pathname === SERVICES_PATH) {
      return handleServicesEndpoint({ request, url, host, identity, projectId, options });
    }
    const action = actionOfPath(url.pathname);
    const connection = action ? await services.connections?.get(action.brand) : null;
    if (!connection) return null;
    const ip = config.clientIp ? config.clientIp(request) : (request.headers.get('cf-connecting-ip') ?? undefined);
    const invocation = serviceConsumerOf(identity, ctx, origin, projectId, services.connections!, ip);
    if (!invocation) return forwardToService(request, connection, { ...host, invocation });
    await readValidCaller(() => identity.callbackCaller(), projectId);
    const block = await serviceBlockOf(request, run);
    return forwardToService(request, connection, { ...host, invocation }, block);
  };
}
