import { acceptBeacon, BEACON_MAX_BYTES } from '@mosetta/telemetry-core/beacon';
import { telemetryOf } from './devServerRequestTrace';
import { DEV_PROJECT, TELEMETRY_BEACON_PATH, TELEMETRY_PATH } from './devServerTypes';
import type { IDevRuntimeState } from './devServerTypes';
import { readBoundedStream } from './devUtils';

export async function handleDevTelemetry(
  request: Request,
  url: URL,
  options: { readonly state: IDevRuntimeState; readonly reqPath: string },
): Promise<Response | null> {
  const { state, reqPath } = options;
  if (reqPath === TELEMETRY_BEACON_PATH) {
    const { store, secret } = telemetryOf(state);
    return acceptBeacon(request, await readBoundedStream(request.body, BEACON_MAX_BYTES), {
      projectId: DEV_PROJECT, tokenSecret: secret, sink: store,
    });
  }
  if (!reqPath.startsWith(TELEMETRY_PATH + '/')) return null;
  if (request.method !== 'GET') return new Response(null, { status: 405 });
  const { store } = telemetryOf(state);
  if (reqPath === TELEMETRY_PATH + '/tail') return store.tail(url.searchParams, request.signal);
  if (reqPath !== TELEMETRY_PATH + '/recent') return new Response(null, { status: 404 });
  return Response.json({ events: store.read(url.searchParams) }, { headers: { 'cache-control': 'no-store' } });
}
