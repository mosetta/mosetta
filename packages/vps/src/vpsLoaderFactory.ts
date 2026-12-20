import { VpsConfigError } from './errors';
import { isBlockedInternalUrl } from './internalUrlGuard';
import { EGRESS_HOST, egressPort, fetchThroughGateway } from './publicFetch';
import { parsePositiveInt } from './vpsEnvConfig';
import type { IVpsResolvedConfig, IVpsWorkerLoader } from './vpsTypes';

interface IVpsLoaderPorts {
  readonly cfg: IVpsResolvedConfig;
  readonly publicReadFetch: (req: Request) => Promise<Response>;
  readonly baseFetch: typeof fetch;
}

export type TVpsLoaderFactory = (ports: IVpsLoaderPorts) => IVpsWorkerLoader;

/** Supply public reads and gateway access without handing a guest the internal loopback. */
export function createVpsLoader(
  ports: IVpsLoaderPorts, loader?: IVpsWorkerLoader, fallback?: TVpsLoaderFactory,
): IVpsWorkerLoader {
  if (!loader) {
    if (!fallback) throw new VpsConfigError('A VPS worker loader is required');
    return fallback(ports);
  }
  if (!loader.setPublicFetch) return loader;
  const { cfg, publicReadFetch, baseFetch } = ports;
  const { env } = cfg;
  const port = egressPort(env.EGRESS_PORT ?? env.EDGE_EGRESS_PORT, parsePositiveInt(env.PORT, 9000));
  const gateway = `http://${env.EGRESS_HOST ?? EGRESS_HOST}:${port}/fetch`;
  loader.setPublicFetch(async (request) => {
    const { origin } = new URL(request.url);
    if (['GET', 'HEAD'].includes(request.method) && [cfg.codeOrigin, cfg.cdnOrigin].includes(origin)) {
      return publicReadFetch(request);
    }
    if (isBlockedInternalUrl(request.url)) return new Response('Forbidden', { status: 403 });
    return fetchThroughGateway(baseFetch, gateway, request);
  });
  return loader;
}
