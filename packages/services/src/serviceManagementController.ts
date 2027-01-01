import type { IServiceConnection } from '@mosetta/host-platform/host';
import type { ISession } from '@mosetta/host-platform/tokens';
import { ServiceProtocolCodec } from './protocolCodec';
import {
  GRANT_MAX,
  INSTALLATIONS_PATH,
  LISTING_PATH,
  REVOKED_STATUS,
} from './protocolTypes';
import type { IServicesHost } from './protocolTypes';
import { ServiceConnectionClient } from './serviceConnectionClient';
import { forgetDefaultServiceState } from './serviceDefaultsCoordinator';
import { isLoopbackOrigin } from './serviceOriginPolicy';

export type { IServiceConnectContext } from './serviceConnectionClient';

/** Caller authorization context for `ServiceManagementController.handleServices`. */
export interface IServiceManagementAuth {
  readonly session: ISession;
  readonly owner: boolean;
}

interface IConnectBody {
  readonly publisher?: unknown;
  readonly brand?: unknown;
  readonly version?: unknown;
  readonly grant?: unknown;
}

/**
 * Handles `/__mosetta__/services` consumer & publisher management operations
 * (listing, publisher offer discovery, connecting, disconnecting, and revoking).
 */
export class ServiceManagementController {
  constructor(private readonly host: IServicesHost) {}

  async handleServices(request: Request, auth: IServiceManagementAuth): Promise<Response> {
    const url = new URL(request.url);
    if (url.searchParams.has('installations') || url.searchParams.has('installation')) {
      return this.handleOwnInstallations(request, url, auth.owner);
    }
    if (!this.host.connections) {
      return ServiceProtocolCodec.refusalResponse(501, 'NO_SERVICES', 'this host keeps no services');
    }
    if (request.method === 'GET') {
      const asked = url.searchParams.get('publisher');
      return asked !== null ? this.offeredBy(asked, url) : this.listServices(url, auth.owner);
    }
    if (!auth.owner) {
      return ServiceProtocolCodec.refusalResponse(403, 'OWNER_ONLY', 'the site\'s owner connects and ends services');
    }
    if (request.method === 'DELETE') return this.disconnectService(url, auth.session);
    if (request.method !== 'POST') return ServiceProtocolCodec.refusalResponse(405, 'METHOD');
    return this.connectRequestedService(request, url, auth.session);
  }

  private async handleOwnInstallations(request: Request, url: URL, owner: boolean): Promise<Response> {
    const installations = this.host.installations;
    if (request.method === 'GET') {
      const rows = installations ? (await installations.list()).map((item) => ServiceProtocolCodec.shownInstallation(item)) : [];
      return ServiceProtocolCodec.jsonResponse(200, { installations: rows, mayChange: owner });
    }
    if (!owner) {
      return ServiceProtocolCodec.refusalResponse(403, 'OWNER_ONLY', 'the site\'s owner stops and resumes serving a site');
    }
    if (!installations) return ServiceProtocolCodec.refusalResponse(404, 'NO_SUCH_INSTALLATION');
    const found = await installations.byId(url.searchParams.get('installation') ?? '');
    if (!found) return ServiceProtocolCodec.refusalResponse(404, 'NO_SUCH_INSTALLATION');
    if (request.method === 'DELETE') {
      if (found.status === 'active') await installations.setStatus(found.id, REVOKED_STATUS);
      const nextStatus = found.status === 'active' ? REVOKED_STATUS : found.status;
      return ServiceProtocolCodec.jsonResponse(200, {
        ok: true,
        installation: ServiceProtocolCodec.shownInstallation({ ...found, status: nextStatus }),
      });
    }
    if (request.method === 'PUT') {
      if (found.status !== REVOKED_STATUS) {
        return ServiceProtocolCodec.refusalResponse(409, 'NOT_STOPPED', `the installation is ${found.status}`);
      }
      await installations.setStatus(found.id, 'active');
      return ServiceProtocolCodec.jsonResponse(200, {
        ok: true,
        installation: ServiceProtocolCodec.shownInstallation({ ...found, status: 'active' }),
      });
    }
    return ServiceProtocolCodec.refusalResponse(405, 'METHOD');
  }

  private async offeredBy(publisher: string, url: URL): Promise<Response> {
    if (!ServiceProtocolCodec.isValidOrigin(publisher, { allowLoopback: isLoopbackOrigin(url) })) {
      return ServiceProtocolCodec.refusalResponse(400, 'BAD_REQUEST', 'publisher: a site\'s origin, https://host');
    }
    let listed: { services?: unknown } | null = null;
    try {
      const res = await this.host.fetch(`${publisher}${LISTING_PATH}`, {
        redirect: 'manual',
        headers: { accept: 'application/json' },
      });
      if (!res.ok) {
        await res.body?.cancel();
      } else {
        listed = await res.json() as { services?: unknown };
      }
    } catch {
      // fallback: network failure maps to a 502 PUBLISHER_UNREACHABLE response below
      listed = null;
    }
    if (!listed) {
      return ServiceProtocolCodec.refusalResponse(502, 'PUBLISHER_UNREACHABLE', `${publisher} did not say what it offers`);
    }
    return ServiceProtocolCodec.jsonResponse(200, { publisher, offered: ServiceProtocolCodec.offersIn(listed) });
  }

  private async stateAtPublisher(connection: IServiceConnection): Promise<string> {
    try {
      const res = await this.host.fetch(`${connection.publisher}${INSTALLATIONS_PATH}`, {
        redirect: 'manual',
        headers: { accept: 'application/json', authorization: `Bearer ${connection.key}` },
      });
      if (res.status === 401) {
        await res.body?.cancel();
        return 'unknown';
      }
      const said = res.ok ? await res.json().catch(() => null) as { status?: unknown } | null : null;
      if (!res.ok) await res.body?.cancel();
      return typeof said?.status === 'string' ? said.status.slice(0, 40) : 'unreachable';
    } catch {
      // fallback: unreachable publisher reports literal 'unreachable' status in health check
      return 'unreachable';
    }
  }

  private async listServices(url: URL, owner: boolean): Promise<Response> {
    const connections = this.host.connections!;
    const [list, declined] = await Promise.all([connections.list(), connections.declined()]);
    const states = url.searchParams.has('check')
      ? await Promise.all(list.map((connection) => this.stateAtPublisher(connection)))
      : null;
    const defaults = this.host.defaults ?? [];
    return ServiceProtocolCodec.jsonResponse(200, {
      services: list.map(({ key: _key, ...shown }, index) => ({
        ...shown,
        ...(states ? { state: states[index] } : {}),
        ...(defaults.some((item) => item.brand === shown.brand && item.publisher === shown.publisher) ? { byDefault: true } : {}),
      })),
      defaults: defaults.filter((item) => item.publisher !== url.origin).map((item) => ({
        publisher: item.publisher,
        brand: item.brand,
        connected: list.some((conn) => conn.brand === item.brand && conn.publisher === item.publisher),
        declined: declined.has(item.brand),
      })),
      mayChange: owner,
    });
  }

  private async disconnectService(url: URL, session: ISession): Promise<Response> {
    const connections = this.host.connections!;
    const brand = url.searchParams.get('brand') ?? '';
    const connection = await connections.get(brand);
    if (!connection) return ServiceProtocolCodec.refusalResponse(404, 'NO_SUCH_SERVICE');
    await this.host.fetch(`${connection.publisher}${INSTALLATIONS_PATH}`, {
      method: 'DELETE',
      redirect: 'manual',
      headers: { authorization: `Bearer ${connection.key}` },
    })
      .then((res) => res.body?.cancel())
      .catch((error: unknown) => console.warn(`services: ${connection.publisher} was not told ${brand} ended`, error));
    await connections.remove(brand);
    if ((this.host.defaults ?? []).some((item) => item.brand === brand)) {
      await connections.decline(brand, session.login);
    }
    forgetDefaultServiceState(url.host, brand);
    await this.host.composition?.detach(brand)
      .catch((error: unknown) => console.warn(`services: ${brand} stayed in the site's composition`, error));
    return ServiceProtocolCodec.jsonResponse(200, { ok: true, brand });
  }

  private async connectRequestedService(request: Request, url: URL, session: ISession): Promise<Response> {
    if (!this.host.secret) return ServiceProtocolCodec.refusalResponse(501, 'NO_SESSION_KEY');
    let body: IConnectBody;
    try {
      body = await request.json() as IConnectBody;
    } catch {
      // fallback: malformed JSON payload produces a 400 refusal
      return ServiceProtocolCodec.refusalResponse(400, 'BAD_REQUEST', 'a JSON body: {publisher, brand, version, grant}');
    }
    const grant = ServiceProtocolCodec.grantOf(body.grant ?? []);
    if (!ServiceProtocolCodec.isValidOrigin(body.publisher, { allowLoopback: isLoopbackOrigin(url) })) {
      return ServiceProtocolCodec.refusalResponse(400, 'BAD_REQUEST', 'publisher: the publishing site\'s origin, https://host');
    }
    if (!ServiceProtocolCodec.isValidBrand(body.brand)) {
      return ServiceProtocolCodec.refusalResponse(400, 'BAD_REQUEST', 'brand: the palette\'s brand');
    }
    if (!ServiceProtocolCodec.isValidVersion(body.version)) {
      return ServiceProtocolCodec.refusalResponse(400, 'BAD_REQUEST', 'version: the palette\'s released version, X.Y.Z');
    }
    if (!grant) {
      return ServiceProtocolCodec.refusalResponse(
        400,
        'BAD_REQUEST',
        `grant: up to ${GRANT_MAX} palettes or palette/tile of this site the service may call`,
      );
    }
    if (body.publisher === url.origin) {
      return ServiceProtocolCodec.refusalResponse(400, 'BAD_REQUEST', 'a site takes its own palettes as code, not as a service');
    }
    const connected = await new ServiceConnectionClient(this.host).connectService(
      { publisher: body.publisher, brand: body.brand, version: body.version, grant },
      { url, session },
    );
    if (connected.ok) forgetDefaultServiceState(url.host, body.brand);
    return connected;
  }
}
