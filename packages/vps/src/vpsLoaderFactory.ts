import { VpsConfigError } from './errors';
import { vpsPublicFetch } from './publicFetch';
import type { IVpsResolvedConfig, IVpsWorkerLoader } from './vpsTypes';

interface IVpsLoaderPorts {
  readonly cfg: IVpsResolvedConfig;
  readonly publicReadFetch: (req: Request) => Promise<Response>;
  readonly publicFetch?: (request: Request) => Promise<Response>;
}

/** Supply public reads and outbound access without handing a guest the internal loopback. */
export function createVpsLoader(ports: IVpsLoaderPorts, loader: IVpsWorkerLoader): IVpsWorkerLoader {
  if (!loader) throw new VpsConfigError('A VPS worker loader is required');
  if (!loader.setPublicFetch) return loader;
  loader.setPublicFetch(vpsPublicFetch(ports.cfg, ports.publicReadFetch, ports.publicFetch));
  return loader;
}
