import { parseReleaseManifestKey, releaseManifestKeyOf } from '@mosetta/core/catalog';
import { isValidExtensionName } from '@mosetta/core/internal';
import type { IDisabledExtension, TExtensionKind } from '@mosetta/core/internal';
import { isValidPackageName } from '@mosetta/core/naming';
import type { IPaletteExtensionToggle, IPaletteExtensionToggleInput } from '@mosetta/tenancy';
import type { IPaletteReleaseOffers, IPaletteReleaseSelection } from '../palettes/paletteReleaseOffers';

export const PALETTE_EXTENSIONS_PATH = '/__mosetta__/distributions/extensions';

type TAvailableRelease = IPaletteReleaseOffers & { readonly source: string };

export interface IPaletteExtensionsHere {
  offers(selection: IPaletteReleaseSelection): Promise<TAvailableRelease | null>;
  disabled(): readonly IDisabledExtension[];
  set(input: IPaletteExtensionToggleInput): Promise<IPaletteExtensionToggle | null>;
}

function isDisabled(options: {
  readonly disabled: readonly IDisabledExtension[];
  readonly source: string;
  readonly palette: string;
  readonly kind: TExtensionKind;
  readonly name: string;
}): boolean {
  const { disabled, source, palette, kind, name } = options;
  return disabled.some((entry) => entry.palette === palette
    && entry.kind === kind
    && entry.name === name
    && (!entry.source || entry.source === source));
}

function buildSnapshot(release: TAvailableRelease, disabled: readonly IDisabledExtension[], owner: boolean) {
  return {
    palette: release.palette,
    version: release.version,
    source: release.source,
    external: release.source.startsWith('ext/'),
    owner,
    slots: release.slots.map((slot) => ({
      id: slot.id,
      tile: slot.tile,
      target: slot.target,
      order: slot.order,
      enabled: !isDisabled({ disabled, source: release.source, palette: release.palette, kind: 'slot', name: slot.target }),
    })),
    points: release.points.map((pt) => ({
      moduleId: pt.moduleId,
      action: pt.action,
      point: pt.point,
      description: pt.description,
      enabled: !isDisabled({ disabled, source: release.source, palette: release.palette, kind: 'point', name: pt.point }),
    })),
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
  if (!isValidPackageName(palette) || (version && !parseReleaseManifestKey(releaseManifestKeyOf(palette, version)))) {
    return null;
  }
  return { palette, source, version };
}

function isDeclared(release: TAvailableRelease, kind: TExtensionKind, name: string): boolean {
  return kind === 'slot'
    ? release.slots.some((slot) => slot.target === name)
    : release.points.some((pt) => pt.point === name);
}

function applyOptimisticToggle(
  current: readonly IDisabledExtension[],
  input: IPaletteExtensionToggleInput,
): IDisabledExtension[] {
  const filtered = current.filter((entry) => !(entry.palette === input.palette
    && entry.kind === input.kind
    && entry.name === input.name
    && (!entry.source || entry.source === input.source)));
  if (!input.enabled) {
    filtered.push({ source: input.source, palette: input.palette, kind: input.kind, name: input.name });
  }
  return filtered;
}

async function saveToggle(
  request: Request,
  here: IPaletteExtensionsHere,
  release: TAvailableRelease,
): Promise<Response> {
  const body: unknown = await request.json().catch(() => null);
  const { kind, name, enabled } = (body ?? {}) as { kind?: unknown; name?: unknown; enabled?: unknown };
  if ((kind !== 'slot' && kind !== 'point') || !isValidExtensionName(name) || typeof enabled !== 'boolean') {
    return failure(400, 'INVALID_EXTENSION_TOGGLE', 'Supply kind ("slot" | "point"), a valid extension name, and boolean enabled');
  }
  if (!isDeclared(release, kind, name)) {
    return failure(400, 'EXTENSION_NOT_DECLARED', `This release does not declare ${kind} "${name}"`);
  }
  const input: IPaletteExtensionToggleInput = {
    source: release.source,
    palette: release.palette,
    kind,
    name,
    enabled,
  };
  const saved = await here.set(input);
  if (!saved) return failure(409, 'PROJECT_INACTIVE', 'Unable to update palette extension settings on this project');
  const nextDisabled = applyOptimisticToggle(here.disabled(), input);
  return reply(200, buildSnapshot(release, nextDisabled, true));
}

/** Serves listing and per-extension enable/disable toggles for a palette release in Workbench. */
export async function handlePaletteExtensions(
  request: Request,
  here: IPaletteExtensionsHere | undefined | null,
  owner: boolean,
): Promise<Response> {
  if (!here) return failure(501, 'PALETTE_EXTENSIONS_UNAVAILABLE', 'Palette extension settings are unavailable on this site');
  const { method } = request;
  if (method !== 'GET' && method !== 'PATCH') return failure(405, 'METHOD_NOT_ALLOWED', 'GET or PATCH required');
  if (method === 'PATCH' && !owner) return failure(403, 'OWNER_ONLY', 'Only a project owner may toggle palette extensions');

  const selection = parseSelection(request);
  if (!selection) return failure(400, 'INVALID_RELEASE', 'Choose a valid palette and optional release version');
  let release: TAvailableRelease | null;
  try {
    release = await here.offers(selection);
  } catch {
    // safe: transient catalog read error leaves stored toggle state intact
    return failure(503, 'PALETTE_CATALOG_UNAVAILABLE', 'The palette release catalog did not answer');
  }
  if (!release) return failure(404, 'PALETTE_RELEASE_NOT_FOUND', 'This palette release is unavailable on the project');
  return method === 'PATCH'
    ? saveToggle(request, here, release)
    : reply(200, buildSnapshot(release, here.disabled(), owner));
}
