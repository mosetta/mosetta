import { createPublicFetch } from '@mosetta/node-host/network';
import { isBlockedInternalUrl } from './internalUrlGuard';
import type { IVpsResolvedConfig } from './vpsTypes';

type TPublicFetch = (request: Request) => Promise<Response>;
const outbound = createPublicFetch();

/** Only exact public object reads can use the host's internal transport. */
export function vpsPublicFetch(
  cfg: IVpsResolvedConfig, publicReadFetch?: TPublicFetch, publicFetch: TPublicFetch = outbound,
): TPublicFetch {
  return async (request) => {
    const { origin } = new URL(request.url);
    if (publicReadFetch && ['GET', 'HEAD'].includes(request.method) && [cfg.codeOrigin, cfg.cdnOrigin].includes(origin)) {
      return publicReadFetch(request);
    }
    if (isBlockedInternalUrl(request.url)) return new Response('Forbidden', { status: 403 });
    return publicFetch(request);
  };
}
