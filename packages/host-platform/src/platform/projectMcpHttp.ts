import type { IDisabledExtension } from '@mosetta/core/internal';
import { isValidPackageName } from '@mosetta/core/naming';
import type { IOfferingModule } from '@mosetta/server-action/mcp';
import type { IStoreConnector } from '@mosetta/stores';
import { isValidMcpActionKey } from '@mosetta/tenancy';
import type {
  IExternalTileHostRecord,
  IPaletteCapabilityPolicy,
  IProjectMcpOverride,
  IProjectMcpOverrideInput,
} from '@mosetta/tenancy';
import { mcpPaletteSourceOf } from '../host/mcpPolicy';
import { buildProjectMcpCatalogPalettes } from './projectMcpCatalog';

export const MCP_CATALOG_PATH = '/__mosetta__/mcp/catalog';
export const MCP_OVERRIDES_PATH = '/__mosetta__/mcp/overrides';

export type TMcpCapabilityStatus = 'granted' | 'needs-consent' | 'denied' | 'none';

export interface IMcpToolCatalogEntry {
  readonly actionKey: string;
  readonly moduleId: string;
  readonly tile: string;
  readonly actionName: string;
  readonly name: string;
  readonly description: string;
  readonly readOnly: boolean;
  readonly kind: 'mcp' | 'builtin';
  readonly enabled: boolean;
  readonly effectiveEnabled: boolean;
  readonly capabilities: readonly string[];
  readonly capabilityStatus: TMcpCapabilityStatus;
  readonly missingCapabilities: readonly string[];
}

export interface IMcpPaletteCatalogEntry {
  readonly palette: string;
  readonly version: string;
  readonly source: string;
  readonly external: boolean;
  readonly builtin: boolean;
  readonly enabled: boolean;
  readonly distributionDisabled: boolean;
  readonly capabilityStatus: TMcpCapabilityStatus;
  readonly missingCapabilities: readonly string[];
  readonly tools: readonly IMcpToolCatalogEntry[];
}

export interface IMcpCatalogSnapshot {
  readonly endpointUrl: string;
  readonly canManage: boolean;
  readonly palettes: readonly IMcpPaletteCatalogEntry[];
}

export interface IProjectMcpHere {
  readonly endpointUrl: string;
  readonly providers: readonly IStoreConnector[];
  readonly disabledDistributions: readonly string[];
  readonly disabledExtensions: readonly IDisabledExtension[];
  readonly mcpOverrides: readonly IProjectMcpOverride[];
  readonly paletteCapabilities: readonly IPaletteCapabilityPolicy[];
  readonly externalTileHosts: readonly IExternalTileHostRecord[];
  listOffers?(): Promise<readonly IOfferingModule[]>;
  setOverride(input: IProjectMcpOverrideInput): Promise<IProjectMcpOverride | null>;
}

function reply(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

function failure(status: number, code: string, message: string): Response {
  return reply(status, { error: { code, message } });
}

/** Serves the complete MCP tools catalog (including disabled/pending tools) for Workbench `/workbench/mcp`. */
export async function handleProjectMcpCatalog(
  request: Request,
  here: IProjectMcpHere | undefined | null,
  options: { readonly canManage: boolean; readonly listOffers?: () => Promise<readonly IOfferingModule[]> },
): Promise<Response> {
  if (!here) return failure(501, 'MCP_SETTINGS_UNAVAILABLE', 'MCP settings are unavailable on this site');
  if (request.method !== 'GET') return failure(405, 'METHOD_NOT_ALLOWED', 'GET required');
  const loader = here.listOffers ?? options.listOffers;
  if (!loader) return failure(501, 'MCP_CATALOG_UNAVAILABLE', 'MCP tool catalog loader is unavailable');
  let modules: readonly IOfferingModule[];
  try {
    modules = await loader();
  } catch {
    // safe: transient offer listing failure surfaces cleanly without leaking internals
    return failure(503, 'MCP_CATALOG_UNAVAILABLE', 'Could not read project server actions');
  }
  const snapshot: IMcpCatalogSnapshot = {
    endpointUrl: here.endpointUrl,
    canManage: options.canManage,
    palettes: buildProjectMcpCatalogPalettes(modules, here),
  };
  return reply(200, snapshot);
}

/** Updates a palette-level (`actionKey === ''`) or action-level (`<tile>.<action>`) MCP override. */
export async function handleProjectMcpOverrides(
  request: Request,
  here: IProjectMcpHere | undefined | null,
  canManage: boolean,
): Promise<Response> {
  if (!here) return failure(501, 'MCP_SETTINGS_UNAVAILABLE', 'MCP settings are unavailable on this site');
  if (request.method !== 'PATCH') return failure(405, 'METHOD_NOT_ALLOWED', 'PATCH required');
  if (!canManage) return failure(403, 'OWNER_ONLY', 'Only a project owner or manager may change MCP tool settings');
  const body: unknown = await request.json().catch(() => null);
  const { palette, source: rawSource, actionKey: rawActionKey, enabled } = (body ?? {}) as {
    palette?: unknown;
    source?: unknown;
    actionKey?: unknown;
    enabled?: unknown;
  };
  if (typeof palette !== 'string' || !isValidPackageName(palette) || typeof enabled !== 'boolean') {
    return failure(400, 'INVALID_MCP_OVERRIDE', 'Supply a valid palette name and boolean enabled value');
  }
  const actionKey = rawActionKey === undefined ? '' : rawActionKey;
  if (!isValidMcpActionKey(actionKey)) {
    return failure(400, 'INVALID_MCP_OVERRIDE', 'actionKey must be empty (palette toggle) or "<tile>.<action>"');
  }
  const source = typeof rawSource === 'string' && rawSource.length > 0 && rawSource.length <= 128
    ? rawSource
    : mcpPaletteSourceOf(here.providers, palette);
  const saved = await here.setOverride({ source, palette, actionKey, enabled });
  if (!saved) return failure(409, 'PROJECT_INACTIVE', 'Unable to update MCP settings on this project');
  return reply(200, { ok: true, override: saved });
}
