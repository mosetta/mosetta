import type { TContentKind } from '@mosetta/content';
import type { TActionCapability } from '@mosetta/server-action/core';
import type { IPaletteActionOffer, IPaletteCapabilityOffer } from './paletteCapabilitiesFields';

export interface IExternalTileHostItem {
  readonly id: string;
  readonly url: string;
  readonly label: string | null;
  readonly allowServerActions: boolean;
  readonly enabled: boolean;
  readonly pin?: { readonly palette: string; readonly version: string; readonly integrity: string };
}

export interface IExternalTileHostsResponse {
  readonly hosts: readonly IExternalTileHostItem[];
  readonly owner: boolean;
  readonly manage: boolean;
  readonly publish: boolean;
}

export interface IExternalCatalogPalette {
  readonly palette: string;
  readonly title: string;
  readonly versions: readonly string[];
  readonly latest: string;
}

export interface IExternalCatalog {
  readonly url: string;
  readonly palettes: readonly IExternalCatalogPalette[];
}

export interface IPaletteContentOffer {
  readonly kind: TContentKind;
  readonly name: string;
  readonly pattern: string | null;
  readonly nameConflict: boolean;
  readonly routeConflict: boolean;
  readonly serverRequired: boolean;
}

export interface IPaletteContentChoice {
  readonly kind: TContentKind;
  readonly name: string;
  readonly newName?: string;
  readonly pattern?: string;
}

export interface IPaletteReleaseOffers {
  readonly url: string;
  readonly palette: string;
  readonly version: string;
  readonly integrity: string;
  readonly tiles: readonly { readonly id: string; readonly tile: string }[];
  readonly actions: readonly IPaletteActionOffer[];
  readonly allowServerActions?: boolean;
  readonly pages?: { readonly digest: string; readonly entries: readonly IPaletteContentOffer[] };
}

export interface IPaletteCapabilitySnapshot {
  readonly owner: boolean;
  readonly palette: string;
  readonly source: string;
  readonly version: string;
  readonly revision: number;
  readonly reviewedVersion: string | null;
  readonly actions: readonly IPaletteActionOffer[];
  readonly capabilities: readonly IPaletteCapabilityOffer[];
  readonly external?: { readonly id: string; readonly allowServerActions: boolean; readonly enabled: boolean };
}

export type TPaletteReply<T> = { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly status: number; readonly message: string };

export async function paletteRequest<T>(path: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', options: { body?: unknown; signal?: AbortSignal } = {}): Promise<TPaletteReply<T>> {
  const { body, signal } = options;
  try {
    const response = await fetch(path, {
      method,
      headers: body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    const json: unknown = await response.json().catch(() => null);
    if (response.ok && json !== null) return { ok: true, value: json as T };
    const error = json as { error?: { message?: string } } | null;
    return { ok: false, status: response.status, message: error?.error?.message ?? `The platform answered ${response.status}` };
  } catch {
    // fallback: network failures surface inline where the request originated
    return { ok: false, status: 0, message: 'Could not reach the platform. Try again.' };
  }
}

export interface IPaletteSlotExtensionItem {
  readonly id: string;
  readonly tile: string;
  readonly target: string;
  readonly order: number;
  readonly enabled: boolean;
}

export interface IPalettePointExtensionItem {
  readonly moduleId: string;
  readonly action: string;
  readonly point: string;
  readonly description: string;
  readonly enabled: boolean;
}

export interface IPaletteExtensionsSnapshot {
  readonly owner: boolean;
  readonly palette: string;
  readonly source: string;
  readonly version: string;
  readonly slots: readonly IPaletteSlotExtensionItem[];
  readonly points: readonly IPalettePointExtensionItem[];
}

export function paletteExtensionsPath(palettes: string, selection: { palette: string; version: string; source?: string }): string {
  const { palette, version, source } = selection;
  const query = new URLSearchParams({ palette, version, ...(source ? { source } : {}) });
  return `${palettes}/extensions?${query}`;
}

export function paletteCapabilityPath(palettes: string, selection: { palette: string; version: string; source?: string }): string {
  const { palette, version, source } = selection;
  const query = new URLSearchParams({ palette, version, ...(source ? { source } : {}) });
  return `${palettes}/capabilities?${query}`;
}

export function savePaletteCapabilities(path: string, snapshot: IPaletteCapabilitySnapshot, selected: ReadonlySet<TActionCapability>): Promise<TPaletteReply<IPaletteCapabilitySnapshot>> {
  return paletteRequest(path, 'PATCH', { body: { revision: snapshot.revision, granted: [...selected] } });
}

export function consentSelection(snapshot: IPaletteCapabilitySnapshot): Set<TActionCapability> {
  return new Set(snapshot.capabilities.filter((offer) => offer.granted || offer.needsConsent || snapshot.revision === 0).map((offer) => offer.name));
}

export async function approveExternalPalette(palettes: string, host: IExternalTileHostItem, selected: ReadonlySet<TActionCapability>): Promise<TPaletteReply<IExternalTileHostItem>> {
  if (!host.pin) return { ok: false, status: 409, message: 'Choose a pinned release before enabling server actions.' };
  const path = paletteCapabilityPath(palettes, { ...host.pin, source: `ext/${host.id}` });
  const read = await paletteRequest<IPaletteCapabilitySnapshot>(path, 'GET');
  if (!read.ok) return read;
  const saved = await savePaletteCapabilities(path, read.value, selected);
  if (!saved.ok) return saved;
  const enabled = await paletteRequest<{ host: IExternalTileHostItem }>(`${palettes}/external`, 'PATCH', { body: { id: host.id, allowServerActions: true } });
  return enabled.ok ? { ok: true, value: enabled.value.host } : enabled;
}
