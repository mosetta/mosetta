// THE PARTS PALETTES PLAY IN THE WORKBENCH (@mosetta/content/workbench): a palette may be its
// ASSISTANT (the action a turn of the conversation is), write DICTATION out, DRAW THE SITE'S ICON —
// it says so itself (`workbench` in its mosetta.json), whichever way the site connects it. Two ways
// (ADR-0090), one address: the workbench asks the action at this site's own address either way —
// the site's server answers for a palette held as code, the host sends the call on to the publisher
// for one taken as a service (the host keeps those connections — capability `services`). No name of
// any palette is known here, and no host plays any of these parts. Where each is played is in
// content/roleRoutes.ts; here are the workbench's hooks and the calls themselves.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useServerAction } from '@mosetta/react/server-action';
import type { TWorkbenchRole } from '@mosetta/content/workbench';
import { heldRolePalettes, roleRouteOf, roleRoutesOf } from '../content/roleRoutes';
import type { IRolePalette, ITakenService } from '../content/roleRoutes';
import { paletteRolesToken } from '../content/contentCommon';

export type { TWorkbenchRole };
export { heldRolePalettes, roleRouteOf, roleRoutesOf };
export type { IRolePalette, ITakenService };

export interface ITakenServicesState {
  readonly services: readonly ITakenService[];
  readonly loading: boolean;
  readonly failed: string | null;
  readonly retry: () => void;
}

interface IServicesCacheEntry {
  state: 'loading' | 'ready' | 'failed';
  services: readonly ITakenService[];
  failed: string | null;
  inFlight: Promise<void> | null;
  listeners: Set<() => void>;
}

const SERVICES_CACHE_SYMBOL = Symbol.for('mosetta.workbench.servicesCache');
const SERVICES_RETRY_DELAY_MS = 1200;

function servicesCache(): Map<string, IServicesCacheEntry> {
  const host = globalThis as Record<symbol, Map<string, IServicesCacheEntry> | undefined>;
  let map = host[SERVICES_CACHE_SYMBOL];
  if (!map) {
    map = new Map<string, IServicesCacheEntry>();
    host[SERVICES_CACHE_SYMBOL] = map;
  }
  return map;
}

function entryOf(path: string): IServicesCacheEntry {
  const cache = servicesCache();
  let entry = cache.get(path);
  if (!entry) {
    entry = { state: 'loading', services: [], failed: null, inFlight: null, listeners: new Set() };
    cache.set(path, entry);
  }
  return entry;
}

function notifyEntry(entry: IServicesCacheEntry): void {
  for (const listener of entry.listeners) listener();
}

async function fetchServicesOnce(path: string, fetchImpl: typeof fetch): Promise<{ ok: true; services: readonly ITakenService[] } | { ok: false; message: string }> {
  try {
    const res = await fetchImpl(path, { headers: { accept: 'application/json' } });
    if (!res.ok) return { ok: false, message: `HTTP ${res.status}` };
    const body = (await res.json()) as { services?: ITakenService[] };
    return { ok: true, services: Array.isArray(body.services) ? body.services : [] };
  } catch (error) {
    return { ok: false, message: error instanceof Error && error.message ? error.message : 'network error' };
  }
}

function loadTakenServices(path: string, force = false, fetchImpl: typeof fetch = fetch): void {
  const entry = entryOf(path);
  if (entry.inFlight) return;
  if (!force && entry.state === 'ready') return;
  entry.state = 'loading';
  entry.failed = null;
  notifyEntry(entry);
  entry.inFlight = (async () => {
    let outcome = await fetchServicesOnce(path, fetchImpl);
    if (!outcome.ok) {
      await new Promise((resolve) => setTimeout(resolve, SERVICES_RETRY_DELAY_MS));
      outcome = await fetchServicesOnce(path, fetchImpl);
    }
    if (outcome.ok) {
      entry.state = 'ready';
      entry.services = outcome.services;
      entry.failed = null;
    } else {
      entry.state = 'failed';
      entry.services = [];
      entry.failed = outcome.message;
    }
    entry.inFlight = null;
    notifyEntry(entry);
  })();
}

/** Clear cached services state for tests or explicit refresh. */
export function resetTakenServicesCache(): void {
  servicesCache().clear();
}

/** Force a fresh read of connected services for this site. */
export function refreshTakenServices(path: string, fetchImpl: typeof fetch = fetch): void {
  loadTakenServices(path, true, fetchImpl);
}

/** what a recording becomes for an action: its bytes, base64 */
async function base64Of(audio: Blob): Promise<string> {
  const view = new Uint8Array(await audio.arrayBuffer());
  let binary = '';
  for (let at = 0; at < view.length; at += 0x8000) binary += String.fromCharCode(...view.subarray(at, at + 0x8000));
  return btoa(binary);
}

/** dictation written out by a palette's action: the recording sent as base64, the words back */
export function transcribeByAction(route: string, fetchImpl: typeof fetch = fetch): (audio: Blob) => Promise<string> {
  return async (audio) => {
    const res = await fetchImpl(route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ audio: await base64Of(audio) }) });
    const body = (await res.json().catch(() => null)) as { text?: unknown; error?: { message?: string } } | null;
    if (!res.ok || typeof body?.text !== 'string') throw new Error(body?.error?.message ?? `the palette answered ${res.status}`);
    return body.text;
  };
}

/** Shared, deduplicated fetch of services connected to this site, with loading/error status and retry. */
export function useTakenServicesState(path: string | null): ITakenServicesState {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!path) return undefined;
    const entry = entryOf(path);
    const bump = () => setTick((n) => n + 1);
    entry.listeners.add(bump);
    if (entry.state === 'loading' && !entry.inFlight) loadTakenServices(path);
    return () => {
      entry.listeners.delete(bump);
    };
  }, [path]);
  const retry = useCallback(() => {
    if (path) refreshTakenServices(path);
  }, [path]);
  if (!path) return { services: [], loading: false, failed: null, retry };
  const entry = entryOf(path);
  return { services: entry.services, loading: entry.state === 'loading', failed: entry.failed, retry };
}

/** the palettes whose server runs at another site, read once the host says where — none where it keeps none */
export function useTakenServices(path: string | null): readonly ITakenService[] {
  return useTakenServicesState(path).services;
}

const NONE: readonly IRolePalette[] = [];

/** the palettes held as code that play a part in the workbench, as the site's catalog says — none until it answers */
export function useHeldRolePalettes(disabled: readonly string[], taken: readonly ITakenService[]): readonly IRolePalette[] {
  const asked = useServerAction({ token: paletteRolesToken, input: {} });
  const catalog = asked.isSuccess() && asked.serverData.ok ? asked.serverData.palettes : null;
  return useMemo(() => (catalog ? heldRolePalettes(catalog, disabled, taken) : NONE), [catalog, disabled, taken]);
}

export interface IRolePalettesState {
  readonly palettes: readonly IRolePalette[];
  readonly loading: boolean;
  readonly failed: string | null;
  readonly retry: () => void;
}

/**
 * The palettes that play parts for this site, with loading/failure state for views that depend on them.
 */
export function useRolePalettesState(project: {
  readonly described?: boolean;
  readonly capabilities: { readonly services?: string };
  readonly disabledDistributions: readonly string[];
}): IRolePalettesState {
  const servicesState = useTakenServicesState(project.capabilities.services ?? null);
  const asked = useServerAction({ token: paletteRolesToken, input: {} });
  const catalog = asked.isSuccess() && asked.serverData.ok ? asked.serverData.palettes : null;
  const held = useMemo(() => (catalog ? heldRolePalettes(catalog, project.disabledDistributions, servicesState.services) : NONE),
    [catalog, project.disabledDistributions, servicesState.services]);
  const palettes = useMemo(() => [...servicesState.services, ...held], [servicesState.services, held]);
  const waitingForProject = project.described === false;
  const waitingForCatalog = !asked.isSuccess() && !asked.isError();
  return {
    palettes,
    loading: waitingForProject || servicesState.loading || waitingForCatalog,
    failed: servicesState.failed,
    retry: servicesState.retry,
  };
}

/**
 * The palettes that play parts for this site, in the order they are asked: the ones whose server
 * runs at another site first, then the ones the site holds as code. `roleRouteOf(…, part)` says
 * where a part is played.
 */
export function useRolePalettes(project: { readonly capabilities: { readonly services?: string }; readonly disabledDistributions: readonly string[] }): readonly IRolePalette[] {
  const services = useTakenServices(project.capabilities.services ?? null);
  const held = useHeldRolePalettes(project.disabledDistributions, services);
  return useMemo(() => [...services, ...held], [services, held]);
}

/** the site's icon drawn by a palette's action and set — its answer as the icon's own door gives it: `{icon}`, or `{error}` */
export const drawIconByAction = (route: string, fetchImpl: typeof fetch = fetch): Promise<Response> => fetchImpl(route, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json' },
  body: '{}',
});
