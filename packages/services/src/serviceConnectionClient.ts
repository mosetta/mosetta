import { Errors } from '@mosetta/core';
import type { IServiceConnection } from '@mosetta/host-platform/host';
import { signToken } from '@mosetta/host-platform/tokens';
import { ServiceProtocolCodec } from './protocolCodec';
import {
  INSTALLATION_KEY_PREFIX,
  INSTALLATIONS_PATH,
  LISTING_PATH,
  PROOF_PREFIX,
  PROOF_TTL_SECONDS,
} from './protocolTypes';
import type {
  IServiceAsked,
  IServiceOffer,
  IServicesHost,
  TServiceSessionIdentity,
} from './protocolTypes';
import type { IServiceTechnicalOutgoing } from './serviceTechnicalIo';

/** Context passed into `ServiceConnectionClient.connectService`. */
export interface IServiceConnectContext {
  readonly url: URL;
  readonly session: TServiceSessionIdentity;
}

interface IPublisherInstallReply {
  readonly installation?: unknown;
  readonly key?: unknown;
  readonly error?: { readonly code?: unknown; readonly message?: unknown };
}

interface IAcceptedInstall {
  readonly installation: string;
  readonly key: string;
}

/**
 * Consumer-side handshake client that signs confirmation proofs, requests
 * installations from a publisher, seals connection keys, and attaches blocks.
 */
export class ServiceConnectionClient {
  constructor(private readonly host: IServicesHost) {}

  async connectService(asked: IServiceAsked, context: IServiceConnectContext): Promise<Response> {
    if (!this.host.secret) return ServiceProtocolCodec.refusalResponse(501, 'NO_SESSION_KEY');
    if (!this.host.technical) return ServiceProtocolCodec.refusalResponse(501, 'TECHNICAL_IO_UNAVAILABLE');
    const now = this.host.now?.() ?? new Date();
    const exp = Math.min(ServiceProtocolCodec.secondsOf(now) + PROOF_TTL_SECONDS, context.session.exp ?? Number.MAX_SAFE_INTEGER);
    const token = await signToken(
      { aud: ServiceProtocolCodec.proofAudience(context.url.hostname), jti: crypto.randomUUID(), ...asked, exp },
      this.host.secret,
    );
    const proof = `${PROOF_PREFIX}${token}`;
    const attempt = await this.host.technical.outgoing({ consumer: context.url.origin, ...asked, proof });
    try {
      const reply = await this.requestPublisherInstall({ asked, context, proof, attempt });
      if (reply instanceof Response) return reply;
      return await this.finalizeConnection({ asked, context, now, attempt, accepted: reply });
    } catch (error) {
      await attempt.uncertain();
      throw error;
    }
  }

  private async settleRejectedInstall(
    answer: Response,
    said: IPublisherInstallReply | null,
    attempt: IServiceTechnicalOutgoing,
  ): Promise<Response> {
    if (answer.status >= 400 && answer.status < 500) {
      await attempt.finish().catch(() => attempt.uncertain());
    } else {
      await attempt.uncertain();
    }
    const code = typeof said?.error?.code === 'string' ? said.error.code : `PUBLISHER_${answer.status}`;
    const status = answer.ok ? 502 : answer.status === 403 ? 403 : 502;
    const message = typeof said?.error?.message === 'string'
      ? said.error.message
      : 'the publisher did not connect the service';
    return ServiceProtocolCodec.refusalResponse(status, code, message);
  }

  private async requestPublisherInstall(input: {
    readonly asked: IServiceAsked;
    readonly context: IServiceConnectContext;
    readonly proof: string;
    readonly attempt: IServiceTechnicalOutgoing;
  }): Promise<IAcceptedInstall | Response> {
    const { asked, context, proof, attempt } = input;
    let answer: Response;
    try {
      answer = await this.host.fetch(`${asked.publisher}${INSTALLATIONS_PATH}`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          consumer: context.url.origin,
          brand: asked.brand,
          version: asked.version,
          grant: asked.grant,
          person: { id: context.session.sub, via: context.session.via, login: context.session.login },
          proof,
        }),
      });
    } catch (caught) {
      const error = Errors.toError(caught);
      await attempt.uncertain();
      return ServiceProtocolCodec.refusalResponse(502, 'PUBLISHER_UNREACHABLE', error.message);
    }
    const said = await answer.json().catch(() => null) as IPublisherInstallReply | null;
    if (
      !answer.ok
      || typeof said?.installation !== 'string'
      || typeof said.key !== 'string'
      || !said.key.startsWith(INSTALLATION_KEY_PREFIX)
    ) {
      return this.settleRejectedInstall(answer, said, attempt);
    }
    return { installation: said.installation, key: said.key };
  }

  private async finalizeConnection(input: {
    readonly asked: IServiceAsked;
    readonly context: IServiceConnectContext;
    readonly now: Date;
    readonly attempt: IServiceTechnicalOutgoing;
    readonly accepted: IAcceptedInstall;
  }): Promise<Response> {
    const { asked, context, now, attempt, accepted } = input;
    const connections = this.host.connections!;
    const offer = await this.offerOf(asked);
    const connection: IServiceConnection = {
      ...asked,
      installation: accepted.installation,
      key: accepted.key,
      at: now.toISOString(),
      by: context.session.login,
      ...(offer?.workbench ? { workbench: offer.workbench } : {}),
    };
    const older = await connections.get(asked.brand);
    await connections.put(connection);
    await attempt.finish();
    if (older && older.installation !== connection.installation) {
      await this.notifyReplacedConnection(older);
    }
    const composed = await this.attachComposition(connection);
    const { key: _key, ...shown } = connection;
    return ServiceProtocolCodec.jsonResponse(200, { ok: true, service: shown, composed });
  }

  private async offerOf(asked: Pick<IServiceAsked, 'publisher' | 'brand' | 'version'>): Promise<IServiceOffer | null> {
    try {
      const res = await this.host.fetch(`${asked.publisher}${LISTING_PATH}`, {
        redirect: 'manual',
        headers: { accept: 'application/json' },
      });
      if (!res.ok) {
        await res.body?.cancel();
        return null;
      }
      const listed = await res.json() as { services?: unknown };
      return ServiceProtocolCodec.offersIn(listed)
        .find((offer) => offer.brand === asked.brand && offer.version === asked.version) ?? null;
    } catch {
      // fallback: missing offer metadata is non-fatal; connection proceeds without workbench roles
      return null;
    }
  }

  private async notifyReplacedConnection(older: IServiceConnection): Promise<void> {
    await this.host.fetch(`${older.publisher}${INSTALLATIONS_PATH}`, {
      method: 'DELETE',
      redirect: 'manual',
      headers: { authorization: `Bearer ${older.key}` },
    })
      .then((res) => res.body?.cancel())
      .catch((error: unknown) => console.warn(`services: ${older.publisher} was not told ${older.installation} ended`, error));
  }

  private async attachComposition(connection: IServiceConnection): Promise<boolean> {
    if (!this.host.composition) return false;
    return this.host.composition.attach(connection).catch((error: unknown) => {
      console.warn(`services: ${connection.brand} did not join the site's composition`, error);
      return false;
    });
  }
}
