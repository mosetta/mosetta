import { EdgeRuntimeWorkerLoader } from './edgeRuntimeLoader';
import { egressPort } from './publicFetch';
import { parsePositiveInt } from './vpsEnvConfig';
import { createVpsHostHandler } from './vpsHostHandler';
import type { IVpsEnv, IVpsRuntime, IVpsWorkerLoader, TVpsMainHandler } from './vpsTypes';

export { VPS_HEALTH_PATH, VPS_TLS_ASK_PATH } from './vpsHostHandler';
export type { IVpsEnv, IVpsNamespaceDatabasePool, IVpsRuntime, IVpsWorkerLoader, TVpsMainHandler } from './vpsTypes';

/**
 * Creates the unified multi-host VPS request handler. Defaults to `supabase/edge-runtime`.
 *
 * Routes:
 * - `GET /__mosetta_vps_health__`: liveness + mode probe
 * - `/__mosetta_vps_cap__`: loopback-only capability bridge for dynamic user isolates
 * - `/__mosetta_vps_tls_ask__`: internal Caddy `on_demand_tls` domain approval endpoint
 * - `idp.<PLATFORM_DOMAIN>`: opt-in local Dev OIDC IdP (strictly gated by `DEV_IDP_ENABLED === '1'`)
 * - `auth.<PLATFORM_DOMAIN>`: `@mosetta/auth-service` (`AuthServiceHttp`)
 * - `api.<PLATFORM_DOMAIN>`: `@mosetta/host-platform` API gateway + `@mosetta/mcp`
 * - `platform.<PLATFORM_DOMAIN>` / `<PLATFORM_DOMAIN>`: cabinet & front-door host
 * - `*.<PROJECTS_DOMAIN>`, `<PROJECTS_DOMAIN>`, and verified custom domains: shared multi-tenant platform host
 */
export function createVpsMainHandler(
  env: IVpsEnv, runtime?: IVpsRuntime & { readonly loader?: undefined },
): TVpsMainHandler<EdgeRuntimeWorkerLoader>;
export function createVpsMainHandler<TLoader extends IVpsWorkerLoader>(
  env: IVpsEnv, runtime: IVpsRuntime & { readonly loader: TLoader },
): TVpsMainHandler<TLoader>;
export function createVpsMainHandler(env: IVpsEnv, runtime?: IVpsRuntime): TVpsMainHandler;
export function createVpsMainHandler(env: IVpsEnv, runtime: IVpsRuntime = {}): TVpsMainHandler {
  return createVpsHostHandler(env, runtime, ({ cfg, publicReadFetch }) => new EdgeRuntimeWorkerLoader(runtime.edgeHost, {
    isolatesDir: env.EDGE_ISOLATES_DIR?.trim() || '/var/lib/mosetta/isolates',
    maxWarmIsolates: parsePositiveInt(env.EDGE_MAX_WARM_ISOLATES, 64),
    capHost: env.EGRESS_HOST,
    capPort: egressPort(env.EGRESS_PORT ?? env.EDGE_EGRESS_PORT, parsePositiveInt(env.PORT, 9000)),
    now: runtime.now,
    publicReadOrigins: [cfg.codeOrigin, cfg.cdnOrigin].filter(Boolean),
    publicReadFetch,
  }));
}
