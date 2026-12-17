import { isValidPackageName } from '@mosetta/core/naming';
import { parseRetiredPaletteVersion } from '@mosetta/tenancy';
import type { IPaletteServerVersionsSummary } from '../palettes/paletteServerVersions';

export const PALETTE_SERVER_VERSIONS_PATH = '/__mosetta__/distributions/server-versions';

export interface IPaletteServerVersionsHere {
  read(selection: { readonly palette: string; readonly source?: string }): Promise<IPaletteServerVersionsSummary | null>;
  retired(): readonly string[];
  setRetired(versions: readonly string[]): Promise<boolean>;
}

function reply(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

function failure(status: number, code: string, message: string): Response {
  return reply(status, { error: { code, message } });
}

function applyRetiredFlags(
  summary: IPaletteServerVersionsSummary,
  retired: readonly string[],
  owner: boolean,
) {
  const retiredSet = new Set(retired);
  return {
    owner,
    ...summary,
    legacyVersions: summary.legacyVersions.map((entry) => ({
      ...entry,
      retired: retiredSet.has(`${summary.palette}@${entry.version}`),
    })),
  };
}

async function readVersionFromRequest(request: Request): Promise<string> {
  const fromQuery = new URL(request.url).searchParams.get('version');
  if (fromQuery) return fromQuery.trim();
  const body = await request.json().catch(() => null) as { version?: unknown } | null;
  return typeof body?.version === 'string' ? body.version.trim() : '';
}

/** Retires a legacy `palette@version` from ServerAction invocation (refuses active `latest` and external pins). */
export async function retirePaletteVersion(options: {
  readonly here: IPaletteServerVersionsHere;
  readonly summary: IPaletteServerVersionsSummary;
  readonly version: string;
}): Promise<Response> {
  const { here, summary, version } = options;
  const parsed = parseRetiredPaletteVersion(`${summary.palette}@${version}`);
  if (!parsed) {
    return failure(400, 'INVALID_VERSION', 'Supply a valid palette release version to retire');
  }
  if (summary.external) {
    return failure(400, 'EXTERNAL_PALETTE_PINNED', 'External palettes only run their pinned version');
  }
  if (summary.activeVersion !== null && parsed.version === summary.activeVersion) {
    return failure(400, 'CANNOT_RETIRE_ACTIVE_VERSION', 'Cannot retire the active latest version — turn the palette off for this site instead');
  }
  const key = `${parsed.pkg}@${parsed.version}`;
  const next = [...new Set([...here.retired(), key])].sort();
  const saved = await here.setRetired(next);
  if (!saved) {
    return failure(409, 'PROJECT_INACTIVE', 'Unable to update retired palette versions on this project');
  }
  return reply(200, applyRetiredFlags(summary, next, true));
}

/** Restores a previously retired `palette@version` back to its manifest-governed lifecycle. */
export async function restorePaletteVersion(options: {
  readonly here: IPaletteServerVersionsHere;
  readonly summary: IPaletteServerVersionsSummary;
  readonly version: string;
}): Promise<Response> {
  const { here, summary, version } = options;
  const parsed = parseRetiredPaletteVersion(`${summary.palette}@${version}`);
  if (!parsed) {
    return failure(400, 'INVALID_VERSION', 'Supply a valid palette release version to restore');
  }
  const key = `${parsed.pkg}@${parsed.version}`;
  const next = here.retired().filter((entry) => entry !== key);
  const saved = await here.setRetired(next);
  if (!saved) {
    return failure(409, 'PROJECT_INACTIVE', 'Unable to update retired palette versions on this project');
  }
  return reply(200, applyRetiredFlags(summary, next, true));
}

/** Serves active/legacy server versions summary and Retire now / Restore mutations in Workbench. */
export async function handlePaletteServerVersions(
  request: Request,
  here: IPaletteServerVersionsHere | null | undefined,
  mayManage: boolean,
): Promise<Response> {
  if (!here) return failure(501, 'SERVER_VERSIONS_UNAVAILABLE', 'Server version lifecycle settings are unavailable on this site');
  const { method } = request;
  if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') {
    return failure(405, 'METHOD_NOT_ALLOWED', 'GET, POST, or DELETE required');
  }
  if (method !== 'GET' && !mayManage) {
    return failure(403, 'OWNER_ONLY', 'Only a project owner or palette manager may retire or restore palette versions');
  }
  const params = new URL(request.url).searchParams;
  const palette = params.get('palette') ?? '';
  const source = params.get('source') || undefined;
  if (!isValidPackageName(palette)) {
    return failure(400, 'INVALID_PALETTE', 'Supply a valid palette package name');
  }
  let summary: IPaletteServerVersionsSummary | null;
  try {
    summary = await here.read({ palette, source });
  } catch {
    // safe: transient catalog read failure leaves stored retired list intact
    return failure(503, 'PALETTE_CATALOG_UNAVAILABLE', 'The palette release catalog did not answer');
  }
  if (!summary) return failure(404, 'PALETTE_NOT_FOUND', 'This palette is unavailable on the project');
  if (method === 'GET') return reply(200, applyRetiredFlags(summary, here.retired(), mayManage));
  const version = await readVersionFromRequest(request);
  return method === 'POST'
    ? retirePaletteVersion({ here, summary, version })
    : restorePaletteVersion({ here, summary, version });
}
