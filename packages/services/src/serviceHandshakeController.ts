import { verifyToken } from '@mosetta/host-platform/tokens';
import {
  fullServerTileId,
  HostContextCodec,
  IDENTITY_HEADER,
  serverActionRoute,
  SITE_HEADER,
} from '@mosetta/server-action/core';
import { ServiceProtocolCodec } from './protocolCodec';
import { isLoopbackOrigin } from './serviceOriginPolicy';
import {
  INSTALL_ACTION,
  INSTALLATION_KEY_PREFIX,
  INSTALLATIONS_PATH,
  PROOF_PREFIX,
  SERVICE_TILE,
} from './protocolTypes';
import type {
  IInstallation,
  IServiceAsked,
  IServicePerson,
  IServicesHost,
} from './protocolTypes';
import type { IServiceTechnicalIncoming } from './serviceTechnicalIo';

interface IParsedInstallRequest {
  readonly consumer: string;
  readonly asked: IServiceAsked;
  readonly grant: readonly string[];
  readonly person: IServicePerson | null;
  readonly proof: string;
}

interface IInstallBody {
  readonly consumer?: unknown;
  readonly brand?: unknown;
  readonly version?: unknown;
  readonly grant?: unknown;
  readonly person?: unknown;
  readonly proof?: unknown;
}

function decodeProofSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    // safe: malformed percent-encoding fails closed as unknown proof (404 NO_SUCH_PROOF)
    return null;
  }
}

/**
 * Handles the public `/.well-known/mosetta/installations` handshake endpoints
 * on both the consumer side (proof confirmation) and publisher side (install,
 * status check, and consumer-initiated removal).
 */
export class ServiceHandshakeController {
  constructor(private readonly host: IServicesHost) {}

  async handleInstallations(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const tail = url.pathname.slice(INSTALLATIONS_PATH.length);
    if (request.method === 'GET' && tail.startsWith('/')) {
      const proof = decodeProofSegment(tail.slice(1));
      if (proof === null) return ServiceProtocolCodec.refusalResponse(404, 'NO_SUCH_PROOF');
      return this.confirmProof(proof, url);
    }
    if (tail) return ServiceProtocolCodec.refusalResponse(404, 'NOT_FOUND');
    if (request.method === 'POST') return this.install(request, url);
    if (request.method === 'GET') return this.statusForConsumer(request);
    if (request.method === 'DELETE') return this.removeForConsumer(request);
    return ServiceProtocolCodec.refusalResponse(405, 'METHOD');
  }

  private async confirmProof(proof: string, url: URL): Promise<Response> {
    if (!this.host.secret || !ServiceProtocolCodec.isValidProof(proof)) {
      return ServiceProtocolCodec.refusalResponse(404, 'NO_SUCH_PROOF');
    }
    const payload = await verifyToken(proof.slice(PROOF_PREFIX.length), this.host.secret);
    const now = this.host.now?.() ?? new Date();
    if (
      !payload
      || payload.aud !== ServiceProtocolCodec.proofAudience(url.hostname)
      || typeof payload.exp !== 'number'
      || ServiceProtocolCodec.secondsOf(now) >= payload.exp
    ) {
      return ServiceProtocolCodec.refusalResponse(404, 'NO_SUCH_PROOF');
    }
    return ServiceProtocolCodec.jsonResponse(200, {
      publisher: payload.publisher,
      brand: payload.brand,
      version: payload.version,
      grant: payload.grant,
      expiresAtMs: payload.exp * 1000,
    });
  }

  private async findInstallationByKey(request: Request): Promise<IInstallation | null> {
    const key = ServiceProtocolCodec.keyOfRequest(request);
    if (!key || !this.host.installations) return null;
    const id = ServiceProtocolCodec.installationIdOfKey(key);
    if (!id) return null;
    const found = await this.host.installations.byId(id);
    if (!found) return null;
    return found.keyHash === await ServiceProtocolCodec.hashKey(key) ? found : null;
  }

  private async statusForConsumer(request: Request): Promise<Response> {
    const found = await this.findInstallationByKey(request);
    if (!found) return ServiceProtocolCodec.refusalResponse(401, 'NOT_AN_INSTALLATION');
    return ServiceProtocolCodec.jsonResponse(200, {
      installation: found.id,
      brand: found.brand,
      version: found.version,
      status: found.status,
    });
  }

  private async removeForConsumer(request: Request): Promise<Response> {
    const found = await this.findInstallationByKey(request);
    if (!found) return ServiceProtocolCodec.refusalResponse(401, 'NOT_AN_INSTALLATION');
    if (found.status === 'active') {
      if (!this.host.technical) {
        return ServiceProtocolCodec.refusalResponse(501, 'TECHNICAL_IO_UNAVAILABLE');
      }
      await this.host.technical.remove(found);
    }
    return ServiceProtocolCodec.jsonResponse(200, { ok: true });
  }

  private async parseInstallRequest(request: Request, url: URL): Promise<IParsedInstallRequest | Response> {
    let body: IInstallBody;
    try {
      body = await request.json() as IInstallBody;
    } catch {
      // fallback: malformed JSON request body translates directly to a 400 refusal
      return ServiceProtocolCodec.refusalResponse(400, 'BAD_REQUEST', 'a JSON body');
    }
    const grant = ServiceProtocolCodec.grantOf(body.grant);
    const person = ServiceProtocolCodec.personOf(body.person);
    if (!ServiceProtocolCodec.isValidOrigin(body.consumer, { allowLoopback: isLoopbackOrigin(url) }) || body.consumer === url.origin) {
      return ServiceProtocolCodec.refusalResponse(400, 'BAD_REQUEST', 'consumer: the connecting site\'s origin');
    }
    if (
      !ServiceProtocolCodec.isValidBrand(body.brand)
      || !ServiceProtocolCodec.isValidVersion(body.version)
      || !grant
      || !ServiceProtocolCodec.isValidProof(body.proof)
    ) {
      return ServiceProtocolCodec.refusalResponse(400, 'BAD_REQUEST', 'brand, version, grant and proof');
    }
    return {
      consumer: body.consumer,
      asked: { publisher: url.origin, brand: body.brand, version: body.version, grant },
      grant,
      person,
      proof: body.proof,
    };
  }

  private async verifyConsumerProof(parsed: IParsedInstallRequest): Promise<number | null> {
    let confirmed: (Partial<IServiceAsked> & { expiresAtMs?: number }) | null = null;
    try {
      const proofUrl = `${parsed.consumer}${INSTALLATIONS_PATH}/${encodeURIComponent(parsed.proof)}`;
      const res = await this.host.fetch(proofUrl, {
        redirect: 'manual',
        headers: { accept: 'application/json' },
      });
      if (!res.ok) {
        await res.body?.cancel();
      } else {
        confirmed = await res.json() as Partial<IServiceAsked> & { expiresAtMs?: number };
      }
    } catch {
      // fallback: unreachable consumer confirmation endpoint fails closed
      confirmed = null;
    }
    const nowMs = (this.host.now?.() ?? new Date()).getTime();
    if (
      !confirmed
      || !ServiceProtocolCodec.sameAsked(parsed.asked, confirmed)
      || !Number.isSafeInteger(confirmed.expiresAtMs)
      || confirmed.expiresAtMs! <= nowMs
    ) {
      return null;
    }
    return confirmed.expiresAtMs!;
  }

  private async runInstallAction(
    parsed: IParsedInstallRequest,
    url: URL,
    admitted: IServiceTechnicalIncoming,
  ): Promise<Response> {
    const actionRoute = serverActionRoute(
      fullServerTileId({ namespace: parsed.asked.brand, name: SERVICE_TILE, version: parsed.asked.version }),
      INSTALL_ACTION,
    );
    const decided = await this.host.runAction!(new Request(`${url.origin}${actionRoute}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [IDENTITY_HEADER]: JSON.stringify({ via: 'service-install', site: parsed.consumer }),
        [SITE_HEADER]: HostContextCodec.encodeSite({ origin: parsed.consumer }),
      },
      body: JSON.stringify({
        consumer: parsed.consumer,
        version: parsed.asked.version,
        grant: parsed.grant,
        ...(parsed.person ? { person: parsed.person } : {}),
      }),
    }));
    if (decided.status === 404) {
      await decided.body?.cancel();
      await admitted.refuse();
      return ServiceProtocolCodec.refusalResponse(
        404,
        'SERVICE_NOT_OFFERED',
        `${parsed.asked.brand}@${parsed.asked.version} is not offered as a service here`,
      );
    }
    const verdict = await decided.json().catch(() => null) as { ok?: unknown; message?: unknown } | null;
    if (!decided.ok || verdict?.ok !== true) {
      if (decided.ok || (decided.status >= 400 && decided.status < 500)) await admitted.refuse();
      else await admitted.uncertain();
      const reason = typeof verdict?.message === 'string'
        ? verdict.message.slice(0, 300)
        : 'the publisher does not serve this site';
      return ServiceProtocolCodec.refusalResponse(403, 'INSTALL_REFUSED', reason);
    }
    const id = `ins_${crypto.randomUUID().replace(/-/g, '')}`;
    const key = `${INSTALLATION_KEY_PREFIX}${id}.${ServiceProtocolCodec.randomSecret()}`;
    await admitted.create({
      id,
      keyHash: await ServiceProtocolCodec.hashKey(key),
      consumer: parsed.consumer,
      brand: parsed.asked.brand,
      version: parsed.asked.version,
      grant: parsed.grant,
      person: parsed.person,
      status: 'active',
      createdAt: (this.host.now?.() ?? new Date()).toISOString(),
    });
    return ServiceProtocolCodec.jsonResponse(200, { installation: id, key });
  }

  private async install(request: Request, url: URL): Promise<Response> {
    if (!this.host.installations || !this.host.runAction) {
      return ServiceProtocolCodec.refusalResponse(404, 'NO_SERVICES_HERE', 'this site offers no services');
    }
    const parsed = await this.parseInstallRequest(request, url);
    if (parsed instanceof Response) return parsed;
    const expiresAtMs = await this.verifyConsumerProof(parsed);
    if (expiresAtMs === null) {
      return ServiceProtocolCodec.refusalResponse(403, 'NOT_CONFIRMED', 'the connecting site did not confirm the request');
    }
    if (!this.host.technical) {
      return ServiceProtocolCodec.refusalResponse(501, 'TECHNICAL_IO_UNAVAILABLE');
    }
    const admitted = await this.host.technical.incoming({
      consumer: parsed.consumer,
      ...parsed.asked,
      proof: parsed.proof,
      expiresAtMs,
    });
    try {
      return await this.runInstallAction(parsed, url, admitted);
    } catch (error) {
      await admitted.uncertain();
      throw error;
    }
  }
}
