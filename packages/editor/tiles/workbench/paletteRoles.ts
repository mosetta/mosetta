// THE PARTS PALETTES PLAY IN THE WORKBENCH (@mosetta/content/workbench): a palette may be its
// ASSISTANT (the action a turn of the conversation is), write DICTATION out, DRAW THE SITE'S ICON —
// it says so itself (`workbench` in its mosetta.json), whichever way the site connects it.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Errors } from '@mosetta/core';
import { useServerAction } from '@mosetta/react/server-action';
import type { TWorkbenchRole } from '@mosetta/content/workbench';
import { EditorRequestError } from '../../src/errors';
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

export interface IRolePalettesState {
  readonly palettes: readonly IRolePalette[];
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

/** Deduplicated cross-bundle cache of taken remote services connected to the site. */
export class TakenServicesStore {
  private static cache(): Map<string, IServicesCacheEntry> {
    const host = globalThis as Record<symbol, Map<string, IServicesCacheEntry> | undefined>;
    let map = host[SERVICES_CACHE_SYMBOL];
    if (!map) {
      map = new Map<string, IServicesCacheEntry>();
      host[SERVICES_CACHE_SYMBOL] = map;
    }
    return map;
  }

  static entryOf(path: string): IServicesCacheEntry {
    const cache = TakenServicesStore.cache();
    let entry = cache.get(path);
    if (!entry) {
      entry = { state: 'loading', services: [], failed: null, inFlight: null, listeners: new Set() };
      cache.set(path, entry);
    }
    return entry;
  }

  static load(path: string, force = false, fetchImpl: typeof fetch = fetch): void {
    const entry = TakenServicesStore.entryOf(path);
    if (entry.inFlight || (!force && entry.state === 'ready')) return;
    entry.state = 'loading';
    entry.failed = null;
    TakenServicesStore.notify(entry);
    entry.inFlight = (async () => {
      let outcome = await TakenServicesStore.fetchOnce(path, fetchImpl);
      if (!outcome.ok) {
        await new Promise((resolve) => setTimeout(resolve, SERVICES_RETRY_DELAY_MS));
        outcome = await TakenServicesStore.fetchOnce(path, fetchImpl);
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
      TakenServicesStore.notify(entry);
    })();
  }

  /** Clear cached services state for tests or explicit refresh. */
  static reset(): void {
    TakenServicesStore.cache().clear();
  }

  /** Force a fresh read of connected services for this site. */
  static refresh(path: string, fetchImpl: typeof fetch = fetch): void {
    TakenServicesStore.load(path, true, fetchImpl);
  }

  private static notify(entry: IServicesCacheEntry): void {
    for (const listener of entry.listeners) listener();
  }

  private static async fetchOnce(
    path: string,
    fetchImpl: typeof fetch,
  ): Promise<{ ok: true; services: readonly ITakenService[] } | { ok: false; message: string }> {
    try {
      const res = await fetchImpl(path, { headers: { accept: 'application/json' } });
      if (!res.ok) return { ok: false, message: `HTTP ${res.status}` };
      const body = (await res.json()) as { services?: ITakenService[] };
      return { ok: true, services: Array.isArray(body.services) ? body.services : [] };
    } catch (error) {
      return { ok: false, message: Errors.toError(error).message || 'network error' };
    }
  }
}

/** Invokes workbench role actions exposed by palettes (transcription and icon generation). */
export class PaletteRoleActions {
  static async encodeBase64(blob: Blob): Promise<string> {
    const view = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let at = 0; at < view.length; at += 0x8000) binary += String.fromCharCode(...view.subarray(at, at + 0x8000));
    return btoa(binary);
  }

  /** Dictation written out by a palette's action: audio sent as base64, transcribed text returned. */
  static transcribe(route: string, fetchImpl: typeof fetch = fetch): (audio: Blob) => Promise<string> {
    return async (audio) => {
      const res = await fetchImpl(route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ audio: await PaletteRoleActions.encodeBase64(audio) }),
      });
      const body = (await res.json().catch(() => null)) as { text?: unknown; error?: { message?: string } } | null;
      if (!res.ok || typeof body?.text !== 'string') {
        throw new EditorRequestError(body?.error?.message ?? `the palette answered ${res.status}`, res.status);
      }
      return body.text;
    };
  }

  /** Requests a palette's icon-drawing action to draw and set the site's icon. */
  static drawIcon(route: string, fetchImpl: typeof fetch = fetch): Promise<Response> {
    return fetchImpl(route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: '{}',
    });
  }
}

/** @deprecated Use TakenServicesStore.reset() instead. */
export function resetTakenServicesCache(): void {
  TakenServicesStore.reset();
}

/** @deprecated Use TakenServicesStore.refresh(...) instead. */
export function refreshTakenServices(path: string, fetchImpl: typeof fetch = fetch): void {
  TakenServicesStore.refresh(path, fetchImpl);
}

/** @deprecated Use PaletteRoleActions.transcribe(...) instead. */
export function transcribeByAction(route: string, fetchImpl: typeof fetch = fetch): (audio: Blob) => Promise<string> {
  return PaletteRoleActions.transcribe(route, fetchImpl);
}

/** @deprecated Use PaletteRoleActions.drawIcon(...) instead. */
export function drawIconByAction(route: string, fetchImpl: typeof fetch = fetch): Promise<Response> {
  return PaletteRoleActions.drawIcon(route, fetchImpl);
}

/** Shared, deduplicated fetch of services connected to this site, with loading/error status and retry. */
export function useTakenServicesState(path: string | null): ITakenServicesState {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!path) return undefined;
    const entry = TakenServicesStore.entryOf(path);
    const bump = (): void => setTick((n) => n + 1);
    entry.listeners.add(bump);
    if (entry.state === 'loading' && !entry.inFlight) TakenServicesStore.load(path);
    return () => {
      entry.listeners.delete(bump);
    };
  }, [path]);
  const retry = useCallback((): void => {
    if (path) TakenServicesStore.refresh(path);
  }, [path]);
  if (!path) return { services: [], loading: false, failed: null, retry };
  const entry = TakenServicesStore.entryOf(path);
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

/** The palettes that play parts for this site, with loading/failure state for views that depend on them. */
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

/** The palettes that play parts for this site, taken remote services first, then site-held code palettes. */
export function useRolePalettes(project: { readonly capabilities: { readonly services?: string }; readonly disabledDistributions: readonly string[] }): readonly IRolePalette[] {
  const services = useTakenServices(project.capabilities.services ?? null);
  const held = useHeldRolePalettes(project.disabledDistributions, services);
  return useMemo(() => [...services, ...held], [services, held]);
}
