import type { IProjectRecord } from '@mosetta/tenancy';
import type { IPaletteService } from '../host/paletteService';
import { findTrustedPalettePolicy } from './systemPaletteOwners';
import type { TTrustedServiceSources } from './systemPaletteOwners';

/** Reserved tool names remain reserved even on installations without a service binding. */
export const COLLECTOR = {
  palette: '@mosetta/telemetry',
  alias: 'collector',
  header: 'x-mosetta-ingest-secret',
  tools: ['site_health', 'telemetry_schema', 'telemetry_query', 'lookup_trace', 'list_dashboards', 'save_dashboard'],
} as const;

export const FORGE = {
  palette: '@mosetta/forge',
  tools: ['check_code', 'build_draft', 'release_code'],
} as const;

export function collectorBinding(env: {
  readonly TELEMETRY_INGEST_URL?: string;
  readonly TELEMETRY_INGEST_SECRET?: string;
}): IPaletteService | undefined {
  const base = env.TELEMETRY_INGEST_URL?.trim();
  const secret = env.TELEMETRY_INGEST_SECRET?.trim();
  if (!base || !secret) return undefined;
  const { palette, alias, header } = COLLECTOR;
  const origin = base.replace(/\/+$/, '').replace(/\/v1\/server$/, '');
  return { palette, alias, header, endpoint: origin + '/v1/palette', secret };
}

/** Consent is independent of the user's on/off switches. Until granted, omit service guests
 * from render closures while keeping the full catalogue available in the installation UI. */
export function renderDisabledOf(
  project: Pick<IProjectRecord, 'paletteCapabilities' | 'disabledDistributions'>,
  trustedServiceSources?: TTrustedServiceSources,
): readonly string[] {
  const disabled = new Set(project.disabledDistributions);
  for (const { palette } of [COLLECTOR, FORGE]) {
    const policy = findTrustedPalettePolicy(project.paletteCapabilities, palette, trustedServiceSources);
    const consented = Boolean(policy && policy.required.length > 0 && policy.required.every((cap) => policy.granted.includes(cap)));
    if (!consented) disabled.add(palette);
  }
  return [...disabled];
}

/** Actions keep their own per-operation admission, including consent and revocation failures. */
export function disabledAtPath(
  pathname: string,
  disabled?: readonly string[],
  renderDisabled?: readonly string[],
): readonly string[] {
  return (!pathname.startsWith('/api/server-action/') ? renderDisabled : undefined) ?? disabled ?? [];
}
