import { SingleDiToken } from '@mosetta/di';
import type { IStoreConnector } from '@mosetta/stores';
import type { ITelemetry, ITelemetryEvent } from '@mosetta/telemetry-core';
import type { ICallerFetch, ISiteOfCall } from '../core/core';
import { ServerActionInvariantError } from '../errors';

// The isolate's provider origin — low-level, NON-secret context.
export const PROVIDER_ORIGIN_TOKEN = new SingleDiToken<string>('@mosetta/server-action/provider-origin');

// The isolate's providers: the host's registry as an isolate may see it.
export const PROVIDERS_TOKEN = new SingleDiToken<readonly IStoreConnector[]>('@mosetta/server-action/providers');

/** a tile host of the site, as an action may know it: its key, public base, and optional palette filter */
export interface ITileHostBase {
  readonly key: string;
  readonly publicBase: string;
  readonly palettes?: readonly string[];
}

export const TILE_HOSTS_TOKEN = new SingleDiToken<readonly ITileHostBase[]>('@mosetta/server-action/tile-hosts');

/** the host's list of tile hosts, or the primary alone at `origin` — malformed entries are dropped */
export function tileHostBasesOf(value: unknown, origin: string | undefined): ITileHostBase[] {
  const listed = Array.isArray(value)
    ? (value as Partial<ITileHostBase>[]).filter((h): h is ITileHostBase => typeof h?.key === 'string' && typeof h.publicBase === 'string' && Boolean(h.publicBase))
    : [];
  if (listed.length) {
    return listed.map(({ key, publicBase, palettes }) => {
      const valid = Array.isArray(palettes) ? palettes.filter((p): p is string => typeof p === 'string' && p.length > 0) : [];
      return valid.length ? { key, publicBase, palettes: valid } : { key, publicBase };
    });
  }
  return origin ? [{ key: 'host', publicBase: origin }] : [];
}

export interface ISecrets {
  /** the value set for `name` (UPPER_SNAKE_CASE), or null when none is */
  get(name: string): Promise<string | null>;
}

export const SECRETS_TOKEN = new SingleDiToken<ISecrets>('@mosetta/server-action/secrets');

export const REQUEST_TOKEN = new SingleDiToken<Request>('@mosetta/server-action/request');

export const SITE_TOKEN = new SingleDiToken<ISiteOfCall>('@mosetta/server-action/site');

/** The host's telemetry capability for this request (falls back to NOOP_TELEMETRY). */
export const TELEMETRY_TOKEN = new SingleDiToken<ITelemetry>('@mosetta/server-action/telemetry');

/** Optional RPC sink provided by a host to forward action telemetry events out of the isolate. */
export interface ITelemetryRpc {
  emit(events: readonly ITelemetryEvent[]): Promise<void> | void;
}

// the server-action isolate's env (stamped at compose time)
export interface IServerActionIsolateEnv {
  readonly PROVIDER_ORIGIN?: string;
  readonly PROVIDERS?: unknown;
  /** the site's tile hosts, `{ key, publicBase }[]` — the primary first (see TILE_HOSTS_TOKEN) */
  readonly TILE_HOSTS?: unknown;
  /** the host's secrets capability for this module (see SECRETS_TOKEN) */
  readonly SECRETS?: unknown;
  /** Optional public JSON cache granted to this action. */
  readonly CACHE?: unknown;
  /** the host's database capability for this project (see DATABASE_TOKEN) */
  readonly DATABASE?: unknown;
  /** Optional host telemetry sink for structured logs, metrics, and events emitted by actions. */
  readonly TELEMETRY?: ITelemetryRpc | null;
  /** Fresh host callback authority from this invocation, never static module data. */
  readonly CALLER_OUTBOUND?: ICallerFetch | null;
  readonly PERSONAL_MEMORY?: ICallerFetch | null;
  readonly PLATFORM?: ICallerFetch | null;
}

/** what the runtime lends a request beyond its answer: work that goes on after it (as a Worker's ctx) */
export interface IIsolateContext {
  waitUntil(work: Promise<unknown>): void;
}

const NO_SECRETS: ISecrets = {
  get: (name) => Promise.reject(new ServerActionInvariantError(
    'SECRETS_UNAVAILABLE',
    `no secrets here: the host runs this module without them (asked for ${name})`,
    { status: 503, exposure: 'internal' },
  )),
};

/** Adapts the host's secrets capability binding into an `ISecrets` client. */
export class SecretsAdapter {
  static of(binding: unknown): ISecrets {
    const get = (binding as { get?: unknown } | null | undefined)?.get;
    if (typeof get !== 'function') return NO_SECRETS;
    return { get: (name) => (binding as ISecrets).get(name) };
  }
}
