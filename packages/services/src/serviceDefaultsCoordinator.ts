import { Errors } from '@mosetta/core';
import type { IDefaultService } from '@mosetta/host-platform/host';
import { ServiceProtocolError } from './errors';
import { ServiceProtocolCodec } from './protocolCodec';
import { LISTING_PATH } from './protocolTypes';
import type {
  IServiceMutationSession,
  IServiceOffer,
  IServicesHost,
  TServiceSessionIdentity,
} from './protocolTypes';
import { ServiceConnectionClient } from './serviceConnectionClient';

/** How long a default service that could not be connected is left alone before retry. */
const DEFAULT_RETRY_MS = 5 * 60_000;
const MAX_DEFAULT_CACHE = 4096;
const defaultsTried = new Map<string, number>();

/** Confirmed connected/up-to-date or declined default services per host+brand inside one isolate. */
const defaultsSatisfied = new Map<string, number>();

/** workerd-safe in-flight markers per host+brand (never share request-bound I/O Promises across requests). */
const defaultsInFlight = new Set<string>();
const IN_FLIGHT_POLL_MS = 10;
const IN_FLIGHT_WAIT_MS = 3_000;

function isDefaultCached(cacheKey: string, now: number): boolean {
  return (defaultsSatisfied.get(cacheKey) ?? 0) > now || (defaultsTried.get(cacheKey) ?? 0) > now;
}

async function waitForInFlightDefault(cacheKey: string, now: number): Promise<boolean> {
  if (!defaultsInFlight.has(cacheKey)) return false;
  const deadline = Date.now() + IN_FLIGHT_WAIT_MS;
  while (defaultsInFlight.has(cacheKey) && Date.now() < deadline) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, IN_FLIGHT_POLL_MS);
    });
  }
  return defaultsInFlight.has(cacheKey) || isDefaultCached(cacheKey, now);
}

/** How long an isolate caches a publisher's offered services list. */
const OFFER_TTL_MS = 5 * 60_000;
const offersKept = new Map<string, { at: number; offer: IServiceOffer | null }>();

function rememberBounded(map: Map<string, number>, key: string, until: number): void {
  if (!map.has(key) && map.size >= MAX_DEFAULT_CACHE) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, until);
}

/** Clears cached default-service satisfaction/backoff for a host (and optional brand) after mutations. */
export function forgetDefaultServiceState(host: string, brand?: string): void {
  if (brand !== undefined) {
    const key = `${host}|${brand}`;
    defaultsSatisfied.delete(key);
    defaultsTried.delete(key);
    return;
  }
  const prefix = `${host}|`;
  for (const key of defaultsSatisfied.keys()) {
    if (key.startsWith(prefix)) defaultsSatisfied.delete(key);
  }
  for (const key of defaultsTried.keys()) {
    if (key.startsWith(prefix)) defaultsTried.delete(key);
  }
}

/** Input options for `ServiceDefaultsCoordinator.connectDefaults`. */
export interface IConnectDefaultsOptions {
  readonly url: URL;
  readonly session: TServiceSessionIdentity;
  readonly defaults: readonly IDefaultService[];
  readonly now?: number;
}

interface IDefaultConnectContext {
  readonly url: URL;
  readonly session: TServiceSessionIdentity;
  readonly now: number;
}

/**
 * Coordinates automatic connection and version upgrades of host-configured
 * default services, deduplicating concurrent installs and backing off failures.
 */
export class ServiceDefaultsCoordinator {
  constructor(private readonly host: IServicesHost) {}

  /** True when every configured external default for this host is already satisfied or in retry backoff. */
  static areSatisfied(url: URL, defaults: readonly IDefaultService[], now = Date.now()): boolean {
    for (const wanted of defaults) {
      if (wanted.publisher === url.origin) continue;
      const cacheKey = `${url.host}|${wanted.brand}`;
      if ((defaultsSatisfied.get(cacheKey) ?? 0) <= now && (defaultsTried.get(cacheKey) ?? 0) <= now) {
        return false;
      }
    }
    return true;
  }

  async connectDefaults(options: IConnectDefaultsOptions): Promise<void> {
    if (!this.host.connections || !this.host.secret) return;
    const now = options.now ?? Date.now();
    for (const wanted of options.defaults) {
      if (wanted.publisher === options.url.origin) continue;
      const cacheKey = `${options.url.host}|${wanted.brand}`;
      if (isDefaultCached(cacheKey, now)) continue;
      if (defaultsInFlight.has(cacheKey) && await waitForInFlightDefault(cacheKey, now)) continue;
      defaultsInFlight.add(cacheKey);
      try {
        await this.connectSingleDefault(wanted, {
          url: options.url,
          session: options.session,
          now,
        });
      } finally {
        defaultsInFlight.delete(cacheKey);
      }
    }
  }

  private async offeredNow(wanted: IDefaultService, now: number): Promise<IServiceOffer | null> {
    const key = `${wanted.publisher}|${wanted.brand}`;
    const kept = offersKept.get(key);
    if (kept && now - kept.at < OFFER_TTL_MS) return kept.offer;
    let offer: IServiceOffer | null = null;
    try {
      const res = await this.host.fetch(`${wanted.publisher}${LISTING_PATH}`, {
        redirect: 'manual',
        headers: { accept: 'application/json' },
      });
      if (res.ok) {
        const listed = await res.json() as { services?: unknown };
        offer = ServiceProtocolCodec.offersIn(listed).find((entry) => entry.brand === wanted.brand) ?? null;
      } else {
        await res.body?.cancel();
      }
    } catch (caught) {
      // fallback: transient publisher listing failure caches null offer and retries after OFFER_TTL_MS
      console.warn(`services: ${wanted.publisher} did not say what it offers`, Errors.toError(caught));
    }
    offersKept.set(key, { at: now, offer });
    return offer;
  }

  private async applyDefaultOffer(
    wanted: IDefaultService,
    offer: IServiceOffer,
    context: IDefaultConnectContext & { readonly upgraded: boolean; readonly started: number },
  ): Promise<void> {
    const cacheKey = `${context.url.host}|${wanted.brand}`;
    rememberBounded(defaultsTried, cacheKey, context.now + DEFAULT_RETRY_MS);
    let mutation: IServiceMutationSession | null = await this.host.management?.defaults(wanted) ?? null;
    if (!mutation) {
      throw new ServiceProtocolError({
        appErrorType: 'SERVICE_MANAGEMENT_UNAVAILABLE',
        message: 'A private service management adapter is required',
        status: 501,
      });
    }
    try {
      const made = await new ServiceConnectionClient(mutation.host).connectService(
        { publisher: wanted.publisher, brand: offer.brand, version: offer.version, grant: offer.grant },
        { url: context.url, session: context.session },
      );
      if (made.ok) {
        await mutation.finish();
        mutation = null;
        defaultsTried.delete(cacheKey);
        rememberBounded(defaultsSatisfied, cacheKey, context.now + OFFER_TTL_MS);
        console.info(JSON.stringify({
          tag: 'mosetta:telemetry',
          event: 'services.defaults.connected',
          host: context.url.host,
          brand: wanted.brand,
          version: offer.version,
          upgraded: context.upgraded,
          durationMs: Date.now() - context.started,
        }));
        return;
      }
      const reason = (await made.text()).slice(0, 300);
      await mutation.finish().catch(() => undefined);
      mutation = null;
      console.warn(JSON.stringify({
        tag: 'mosetta:telemetry',
        event: 'services.defaults.refused',
        host: context.url.host,
        brand: wanted.brand,
        status: made.status,
        durationMs: Date.now() - context.started,
        reason,
      }));
    } catch (caught) {
      if (mutation) {
        await mutation.finish().catch(() => undefined);
      }
      throw caught;
    }
  }

  private async connectSingleDefault(wanted: IDefaultService, context: IDefaultConnectContext): Promise<void> {
    const started = Date.now();
    const cacheKey = `${context.url.host}|${wanted.brand}`;
    try {
      if ((await this.host.connections!.declined()).has(wanted.brand)) {
        rememberBounded(defaultsSatisfied, cacheKey, context.now + OFFER_TTL_MS);
        return;
      }
      const held = await this.host.connections!.get(wanted.brand);
      const offer = await this.offeredNow(wanted, context.now);
      if (!offer) {
        if (!held) {
          console.warn(JSON.stringify({
            tag: 'mosetta:telemetry',
            event: 'services.defaults.no_offer',
            host: context.url.host,
            brand: wanted.brand,
            publisher: wanted.publisher,
            durationMs: Date.now() - started,
          }));
        }
        return;
      }
      if (held && (held.publisher !== wanted.publisher || !ServiceProtocolCodec.olderThan(held.version, offer.version))) {
        rememberBounded(defaultsSatisfied, cacheKey, context.now + OFFER_TTL_MS);
        return;
      }
      await this.applyDefaultOffer(wanted, offer, { ...context, upgraded: Boolean(held), started });
    } catch (caught) {
      const error = Errors.toError(caught);
      const message = `${error.name}: ${error.message}`;
      console.warn(JSON.stringify({
        tag: 'mosetta:telemetry',
        event: 'services.defaults.error',
        host: context.url.host,
        brand: wanted.brand,
        durationMs: Date.now() - started,
        error: message.slice(0, 300),
      }));
    }
  }
}
