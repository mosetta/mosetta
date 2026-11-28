import { Errors } from '@mosetta/core';
import type { IServiceConnection } from '@mosetta/host-platform/host';
import {
  BLOCK_GIVEN_HEADER,
  BLOCK_HEADER,
  BLOCK_ORIGIN_HEADER,
  SERVICE_CALL_HEADER,
} from '@mosetta/server-action/core';
import { ServiceProtocolCodec } from './protocolCodec';
import { SERVICE_BLOCK_MAX } from './protocolTypes';
import type { IServicesHost } from './protocolTypes';

/**
 * Consumer-side proxy client that probes block context and forwards human
 * server-action calls exclusively over the trusted private invocation bridge.
 */
export class ServiceProxyClient {
  constructor(private readonly host: IServicesHost) {}

  /**
   * Probes the local runner (`SERVICE_CALL_HEADER`) for the published block context
   * of an incoming action call, or returns `null` when unavailable.
   */
  static async probeServiceBlock(
    request: Request,
    ask: (probe: Request) => Promise<Response>,
  ): Promise<string | null> {
    if (!request.headers.has(BLOCK_ORIGIN_HEADER)) return null;
    const headers = new Headers(request.headers);
    headers.delete(BLOCK_GIVEN_HEADER);
    headers.delete('content-length');
    headers.set(SERVICE_CALL_HEADER, '1');
    try {
      const answer = await ask(new Request(request.url, { method: 'POST', headers }));
      await answer.body?.cancel();
      return answer.headers.has(SERVICE_CALL_HEADER) ? answer.headers.get(BLOCK_HEADER) : null;
    } catch (caught) {
      // fallback: block probe failure degrades to null context rather than blocking the service call
      console.warn('services: the calling block was not read', Errors.toError(caught));
      return null;
    }
  }

  /** Forwards a human service action call through the private invocation bridge. */
  async forward(
    request: Request,
    connection: IServiceConnection,
    block: string | null = null,
  ): Promise<Response> {
    const action = ServiceProtocolCodec.actionOfPath(new URL(request.url).pathname);
    if (!action || action.brand !== connection.brand) {
      return ServiceProtocolCodec.refusalResponse(403, 'NOT_THIS_PALETTE');
    }
    if (!this.host.invocation) {
      return ServiceProtocolCodec.refusalResponse(
        501,
        'PRIVATE_SERVICE_UNAVAILABLE',
        'Human service calls require a trusted same-installation bridge.',
      );
    }
    const answer = await this.host.invocation.invoke(request, {
      brand: connection.brand,
      installation: connection.installation,
      publisher: connection.publisher,
      block: block && block.length <= SERVICE_BLOCK_MAX ? block : null,
    });
    const back = new Response(answer.body, answer);
    back.headers.delete('set-cookie');
    return back;
  }
}
