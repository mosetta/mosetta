import type { IDefaultService, IServiceConnection } from '@mosetta/host-platform/host';
import type { ISession } from '@mosetta/host-platform/tokens';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import { ServiceProtocolCodec } from './protocolCodec';
import type {
  IHeldValues,
  IInstallations,
  IServiceActionAddress,
  IServiceConnections,
  IServicesHost,
  TServiceSessionIdentity,
} from './protocolTypes';
import { ServiceDefaultsCoordinator } from './serviceDefaultsCoordinator';
import { ServiceHandshakeController } from './serviceHandshakeController';
import { ServiceManagementController } from './serviceManagementController';
import { ServiceProxyClient } from './serviceProxyClient';
import { CONNECTION_NAMES_TTL_MS, SealedServiceConnections, SqlServiceInstallations } from './serviceStores';

export * from './protocolTypes';
export { ServiceProtocolCodec } from './protocolCodec';
export { CONNECTION_NAMES_TTL_MS, SealedServiceConnections, SqlServiceInstallations } from './serviceStores';
export type { ISealedServiceConnectionsOptions } from './serviceStores';
export { ServiceConnectionClient } from './serviceConnectionClient';
export { ServiceHandshakeController } from './serviceHandshakeController';
export { ServiceManagementController } from './serviceManagementController';
export type { IServiceConnectContext, IServiceManagementAuth } from './serviceManagementController';
export { ServiceDefaultsCoordinator } from './serviceDefaultsCoordinator';
export type { IConnectDefaultsOptions } from './serviceDefaultsCoordinator';
export { ServiceProxyClient } from './serviceProxyClient';

/** @deprecated Use `ServiceProtocolCodec.actionOfPath` instead. */
export function actionOfPath(pathname: string): IServiceActionAddress | null {
  return ServiceProtocolCodec.actionOfPath(pathname);
}

/** @deprecated Use `ServiceProtocolCodec.grantAllows` instead. */
export function grantAllows(grant: readonly string[], brand: string, tile: string): boolean {
  return ServiceProtocolCodec.grantAllows(grant, brand, tile);
}

/** @deprecated Use `ServiceProtocolCodec.grantOf` instead. */
export function grantOf(value: unknown): string[] | null {
  return ServiceProtocolCodec.grantOf(value);
}

/** @deprecated Use `new SealedServiceConnections(...)` instead. */
export function connectionsOver(
  values: IHeldValues,
  projectId: string,
  now: () => number = () => Date.now(),
  cacheMs: number = CONNECTION_NAMES_TTL_MS,
): IServiceConnections {
  return new SealedServiceConnections({ values, projectId, now, cacheMs });
}

/** @deprecated Use `new SqlServiceInstallations(database)` instead. */
export function installationsOver(database: () => IDatabaseRpc): IInstallations {
  return new SqlServiceInstallations(database);
}

/** @deprecated Use `new ServiceManagementController(host).handleServices(...)` instead. */
export function handleServices(
  request: Request,
  host: IServicesHost,
  session: ISession,
  owner: boolean,
): Promise<Response> {
  return new ServiceManagementController(host).handleServices(request, { session, owner });
}

/** @deprecated Use `new ServiceDefaultsCoordinator(host).connectDefaults(...)` instead. */
export function connectDefaults(
  url: URL,
  session: TServiceSessionIdentity,
  defaults: readonly IDefaultService[],
  host: IServicesHost,
  now: number = Date.now(),
): Promise<void> {
  return new ServiceDefaultsCoordinator(host).connectDefaults({ url, session, defaults, now });
}

/** @deprecated Use `new ServiceHandshakeController(host).handleInstallations(...)` instead. */
export function handleInstallations(request: Request, host: IServicesHost): Promise<Response> {
  return new ServiceHandshakeController(host).handleInstallations(request);
}

/** @deprecated Use `ServiceProxyClient.probeServiceBlock(...)` instead. */
export function serviceBlockOf(
  request: Request,
  ask: (probe: Request) => Promise<Response>,
): Promise<string | null> {
  return ServiceProxyClient.probeServiceBlock(request, ask);
}

/** @deprecated Use `new ServiceProxyClient(host).forward(...)` instead. */
export function forwardToService(
  request: Request,
  connection: IServiceConnection,
  host: IServicesHost,
  block: string | null = null,
): Promise<Response> {
  return new ServiceProxyClient(host).forward(request, connection, block);
}

/** @deprecated Use `ServiceProtocolCodec.grantedListing(...)` instead. */
export function grantedListing(response: Response, grant: readonly string[]): Promise<Response> {
  return ServiceProtocolCodec.grantedListing(response, grant);
}
