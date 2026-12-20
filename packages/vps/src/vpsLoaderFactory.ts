import { EdgeRuntimeWorkerLoader } from './edgeRuntimeLoader';
import { isBlockedInternalUrl } from './internalUrlGuard';
import { EGRESS_HOST, egressPort, fetchThroughGateway } from './publicFetch';
import { parsePositiveInt } from './vpsEnvConfig';
import type { IVpsEnv, IVpsResolvedConfig, IVpsRuntime, IVpsWorkerLoader } from './vpsTypes';

/** Supply the host's public read and gateway ports without handing a guest the internal loopback. */
export function createVpsLoader(options: {
  readonly env: IVpsEnv;
  readonly cfg: IVpsResolvedConfig;
  readonly runtime: IVpsRuntime;
  readonly publicReadFetch: (req: Request) => Promise<Response>;
  readonly baseFetch: typeof fetch;
}): IVpsWorkerLoader {
  const { env, cfg, runtime, publicReadFetch } = options;
  if (runtime.loader) {
    if (runtime.loader.setPublicFetch) {
      const port = egressPort(env.EGRESS_PORT ?? env.EDGE_EGRESS_PORT, parsePositiveInt(env.PORT, 9000));
      const gateway = `http://${env.EGRESS_HOST ?? EGRESS_HOST}:${port}/fetch`;
      runtime.loader.setPublicFetch(async (request) => {
        const { origin } = new URL(request.url);
        if (['GET', 'HEAD'].includes(request.method) && [cfg.codeOrigin, cfg.cdnOrigin].includes(origin)) {
          return publicReadFetch(request);
        }
        if (isBlockedInternalUrl(request.url)) return new Response('Forbidden', { status: 403 });
        return fetchThroughGateway(options.baseFetch, gateway, request);
      });
    }
    return runtime.loader;
  }
  return new EdgeRuntimeWorkerLoader(runtime.edgeHost, {
    isolatesDir: env.EDGE_ISOLATES_DIR?.trim() || '/var/lib/mosetta/isolates',
    maxWarmIsolates: parsePositiveInt(env.EDGE_MAX_WARM_ISOLATES, 64),
    capHost: env.EGRESS_HOST,
    capPort: egressPort(env.EGRESS_PORT ?? env.EDGE_EGRESS_PORT, parsePositiveInt(env.PORT, 9000)),
    now: runtime.now,
    publicReadOrigins: [cfg.codeOrigin, cfg.cdnOrigin].filter(Boolean),
    publicReadFetch,
  });
}
