import { requiresPaletteConsent } from '../host/paletteMcp';
import { parseReleaseManifestKey, releaseManifestKeyOf } from '@mosetta/core/catalog';
import { isValidPackageName } from '@mosetta/core/naming';
import { ACTION_CAPABILITIES } from '@mosetta/server-action/core';
import type { TActionCapability } from '@mosetta/server-action/core';
import { paletteCapabilitiesOf } from '@mosetta/tenancy';
import type { IExternalTileHostRecord, IPaletteCapabilityPolicy, IPaletteCapabilitySelection } from '@mosetta/tenancy';
import type { IPaletteReleaseOffers, IPaletteReleaseSelection } from '../palettes/paletteReleaseOffers';

export const PALETTE_CAPABILITIES_PATH = '/__mosetta__/distributions/capabilities';

type TAvailableRelease = IPaletteReleaseOffers & { readonly source: string };

export interface IPaletteHostGrants {
  readonly database: boolean;
  readonly secrets: boolean;
  readonly telemetry: boolean;
  readonly contentWrite: boolean;
}

/** Computes read-only host runtime grants for a palette release from the already-loaded project config. */
export function resolvePaletteHostGrants(
  source: string,
  host?: Partial<IPaletteHostGrants>,
): IPaletteHostGrants {
  const external = source.startsWith('ext/');
  return {
    database: !external && Boolean(host?.database),
    secrets: !external && Boolean(host?.secrets),
    telemetry: Boolean(host?.telemetry),
    contentWrite: !external && Boolean(host?.contentWrite),
  };
}

export interface IPaletteCapabilitiesHere {
  offers(selection: IPaletteReleaseSelection): Promise<TAvailableRelease | null>;
  policy(source: string, palette: string): IPaletteCapabilityPolicy | undefined;
  external(source: string): IExternalTileHostRecord | undefined;
  hostGrants?(release: TAvailableRelease): IPaletteHostGrants;
  put(selection: IPaletteCapabilitySelection, revision: number): Promise<IPaletteCapabilityPolicy | null>;
}

function decisionsOf(release: TAvailableRelease, policy?: IPaletteCapabilityPolicy) {
  const required = new Set(release.actions.flatMap((action) => action.required));
  const optional = new Set(release.actions.flatMap((action) => action.optional));
  const external = release.source.startsWith('ext/');
  const sameRelease = policy?.version === release.version;
  return ACTION_CAPABILITIES.filter((name) => required.has(name) || optional.has(name)).map((name) => {
    const needsConsent = required.has(name) && (
      name === 'admin.api' && !sameRelease && !['@mosetta/editor', '@mosetta/platform'].includes(release.palette)
      || external && !sameRelease || !policy && requiresPaletteConsent(release.palette) || Boolean(policy && !policy.required.includes(name))
    );
    const previouslyGranted = policy ? policy.granted.includes(name) : !external;
    return { name, required: required.has(name), granted: previouslyGranted && !needsConsent && (!external || sameRelease), needsConsent };
  });
}

export function paletteReleaseNeedsConsent(release: TAvailableRelease, policy?: IPaletteCapabilityPolicy): boolean {
  return decisionsOf(release, policy).some((capability) => capability.needsConsent);
}

function snapshot(input: {
  readonly release: TAvailableRelease;
  readonly policy: IPaletteCapabilityPolicy | undefined;
  readonly owner: boolean;
  readonly external: IExternalTileHostRecord | undefined;
  readonly hostGrants: IPaletteHostGrants;
}) {
  const { release, policy, owner, external, hostGrants } = input;
  return {
    ...release,
    owner,
    revision: policy?.revision ?? 0,
    reviewedVersion: policy?.version ?? null,
    capabilities: decisionsOf(release, policy),
    hostGrants,
    ...(external ? { external: { id: external.id, allowServerActions: external.allowServerActions, enabled: external.enabled } } : {}),
  };
}

function reply(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

function failure(status: number, code: string, message: string): Response {
  return reply(status, { error: { code, message } });
}

function parseSelection(request: Request): IPaletteReleaseSelection | null {
  const params = new URL(request.url).searchParams;
  const palette = params.get('palette') ?? '';
  const source = params.get('source') || undefined;
  const version = params.get('version') || undefined;
  if (!isValidPackageName(palette) || (version && !parseReleaseManifestKey(releaseManifestKeyOf(palette, version)))
    || (request.method === 'PATCH' && !version)) return null;
  return { palette, source, version };
}

async function savePolicy(request: Request, here: IPaletteCapabilitiesHere, release: TAvailableRelease): Promise<Response> {
  const body: unknown = await request.json().catch(() => null);
  const { revision, granted } = (body ?? {}) as { revision?: unknown; granted?: unknown };
  const selected = paletteCapabilitiesOf(granted);
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0
    || !Array.isArray(granted) || granted.length !== selected.length) {
    return failure(400, 'INVALID_POLICY', 'Supply a revision and a list of supported capabilities');
  }
  const offered = decisionsOf(release);
  const declared = new Set<TActionCapability>(offered.map((cap) => cap.name));
  if (selected.some((cap) => !declared.has(cap))) {
    return failure(400, 'CAPABILITY_NOT_REQUESTED', 'The release does not request one of the selected capabilities');
  }
  const saved = await here.put({
    source: release.source, palette: release.palette, version: release.version,
    required: offered.filter((cap) => cap.required).map((cap) => cap.name),
    granted: selected,
  }, revision);
  const grants = here.hostGrants ? here.hostGrants(release) : resolvePaletteHostGrants(release.source);
  return saved ? reply(200, snapshot({ release, policy: saved, owner: true, external: here.external(release.source), hostGrants: grants }))
    : failure(409, 'POLICY_REVISION_MISMATCH', 'The palette policy changed. Reload it before applying your choices');
}

/** Serves settings and revocation for the source-qualified, exact release an owner reviewed. */
export async function handlePaletteCapabilities(request: Request, here: IPaletteCapabilitiesHere | undefined | null, owner: boolean): Promise<Response> {
  if (!here) return failure(501, 'PALETTE_POLICY_UNAVAILABLE', 'Palette capability settings are unavailable on this site');
  const { method } = request;
  if (method !== 'GET' && method !== 'PATCH') return failure(405, 'METHOD_NOT_ALLOWED', 'GET or PATCH required');
  if (method === 'PATCH' && !owner) return failure(403, 'OWNER_ONLY', 'Only a project owner may approve palette capabilities');

  const selection = parseSelection(request);
  if (!selection) return failure(400, 'INVALID_RELEASE', 'Choose a valid palette and an exact release version');
  let release: TAvailableRelease | null;
  try {
    release = await here.offers(selection);
  } catch {
    // safe: The catalog can be temporarily unavailable while the stored policy remains active.
    return failure(503, 'PALETTE_CATALOG_UNAVAILABLE', 'The palette release catalog did not answer');
  }
  if (!release) return failure(404, 'PALETTE_RELEASE_NOT_FOUND', 'This palette release is unavailable on the project');
  const policy = here.policy(release.source, release.palette);
  const grants = here.hostGrants ? here.hostGrants(release) : resolvePaletteHostGrants(release.source);
  return method === 'PATCH' ? savePolicy(request, here, release)
    : reply(200, snapshot({ release, policy, owner, external: here.external(release.source), hostGrants: grants }));
}
