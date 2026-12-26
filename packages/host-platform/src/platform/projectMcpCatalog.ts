import { parseTileId } from '@mosetta/core/naming';
import type { IDescribedAction, TActionCapability } from '@mosetta/server-action/core';
import type { IOfferingModule } from '@mosetta/server-action/mcp';
import type { IExternalTileHostRecord, IPaletteCapabilityPolicy } from '@mosetta/tenancy';
import { isMcpPaletteDisabled, mcpActionKeyOf, mcpOverrideStateOf, mcpPaletteSourceOf } from '../host/mcpPolicy';
import { requiresPaletteConsent } from '../host/paletteMcp';
import type { IMcpPaletteCatalogEntry, IMcpToolCatalogEntry, IProjectMcpHere, TMcpCapabilityStatus } from './projectMcpHttp';

const BUILTIN_PALETTE = '@mosetta/editor';

interface ICapabilityAssessment {
  readonly status: TMcpCapabilityStatus;
  readonly missing: readonly string[];
}

function assessPoliciedCapabilities(
  required: readonly TActionCapability[],
  policy: IPaletteCapabilityPolicy,
): ICapabilityAssessment {
  const missing: string[] = [];
  let hasUnreviewed = false;
  for (const cap of required) {
    if (!policy.required.includes(cap)) {
      hasUnreviewed = true;
      missing.push(cap);
    } else if (!policy.granted.includes(cap)) {
      missing.push(cap);
    }
  }
  if (!missing.length) return { status: 'granted', missing: [] };
  return { status: hasUnreviewed ? 'needs-consent' : 'denied', missing };
}

function isExternalHostApproved(externalHost: IExternalTileHostRecord | undefined, version: string): boolean {
  return Boolean(externalHost?.enabled && externalHost.allowServerActions && externalHost.pin?.version === version);
}

function assessUnpoliciedCapabilities(
  palette: string,
  required: readonly TActionCapability[],
): ICapabilityAssessment {
  const needsAdmin = required.includes('admin.api') && palette !== BUILTIN_PALETTE && palette !== '@mosetta/platform';
  return needsAdmin ? { status: 'needs-consent', missing: ['admin.api'] } : { status: 'granted', missing: [] };
}

function assessActionCapabilities(options: {
  readonly palette: string;
  readonly version: string;
  readonly source: string;
  readonly required: readonly TActionCapability[];
  readonly policy: IPaletteCapabilityPolicy | undefined;
  readonly externalHost: IExternalTileHostRecord | undefined;
}): ICapabilityAssessment {
  const { palette, version, source, required, policy, externalHost } = options;
  const external = source.startsWith('ext/');
  if (external && !isExternalHostApproved(externalHost, version)) {
    return { status: 'needs-consent', missing: required.length ? [...required] : ['server.approval'] };
  }
  if (!required.length) return { status: 'none', missing: [] };
  if (requiresPaletteConsent(palette) && (!policy || !required.includes('host.outbound'))) {
    return { status: 'needs-consent', missing: [...required] };
  }
  if (external && policy?.version !== version) {
    return { status: 'needs-consent', missing: [...required] };
  }
  return policy ? assessPoliciedCapabilities(required, policy) : assessUnpoliciedCapabilities(palette, required);
}

function aggregatePaletteStatus(tools: readonly IMcpToolCatalogEntry[]): ICapabilityAssessment {
  const missing = [...new Set(tools.flatMap((tool) => tool.missingCapabilities))];
  if (tools.some((tool) => tool.capabilityStatus === 'needs-consent')) return { status: 'needs-consent', missing };
  if (tools.some((tool) => tool.capabilityStatus === 'denied')) return { status: 'denied', missing };
  if (tools.some((tool) => tool.capabilityStatus === 'granted')) return { status: 'granted', missing: [] };
  return { status: 'none', missing: [] };
}

function mcpDescriptorOf(palette: string, action: IDescribedAction): {
  readonly name: string;
  readonly description: string;
  readonly readOnly: boolean;
  readonly kind: 'mcp' | 'builtin';
} | null {
  if (action.mcp) {
    return {
      name: action.mcp.name,
      description: action.mcp.description,
      readOnly: action.mcp.readOnly === true,
      kind: 'mcp',
    };
  }
  if (action.tool && palette === BUILTIN_PALETTE) {
    return {
      name: action.tool,
      description: action.description || action.name,
      readOnly: action.readOnly === true,
      kind: 'builtin',
    };
  }
  return null;
}

interface IPaletteAccumulator {
  readonly palette: string;
  readonly version: string;
  readonly source: string;
  readonly tools: IMcpToolCatalogEntry[];
}

function buildToolEntry(options: {
  readonly moduleId: string;
  readonly ref: NonNullable<ReturnType<typeof parseTileId>>;
  readonly source: string;
  readonly action: IDescribedAction;
  readonly here: IProjectMcpHere;
}): IMcpToolCatalogEntry | null {
  const { moduleId, ref, source, action, here } = options;
  const descriptor = mcpDescriptorOf(ref.pkg, action);
  if (!descriptor) return null;
  const policy = here.paletteCapabilities.find((entry) => entry.source === source && entry.palette === ref.pkg);
  const externalHost = source.startsWith('ext/')
    ? here.externalTileHosts.find((entry) => `ext/${entry.id}` === source)
    : undefined;
  const required = action.capabilities ?? [];
  const cap = assessActionCapabilities({
    palette: ref.pkg, version: ref.version, source, required, policy, externalHost,
  });
  const state = mcpOverrideStateOf({
    palette: ref.pkg,
    source,
    tile: ref.tile,
    actionName: action.name,
    disabledDistributions: here.disabledDistributions,
    disabledExtensions: here.disabledExtensions,
    mcpOverrides: here.mcpOverrides,
  });
  const distributionDisabled = here.disabledDistributions.includes(ref.pkg);
  const capAllowed = cap.status !== 'needs-consent' && cap.status !== 'denied';
  return {
    actionKey: mcpActionKeyOf(ref.tile, action.name),
    moduleId,
    tile: ref.tile,
    actionName: action.name,
    name: descriptor.name,
    description: descriptor.description,
    readOnly: descriptor.readOnly,
    kind: descriptor.kind,
    enabled: state.actionEnabled,
    effectiveEnabled: !distributionDisabled && state.paletteEnabled && state.actionEnabled && capAllowed,
    capabilities: [...required],
    capabilityStatus: cap.status,
    missingCapabilities: cap.missing,
  };
}

/** Projects raw server-action module offers and project MCP overrides into grouped Workbench rows. */
export function buildProjectMcpCatalogPalettes(
  modules: readonly IOfferingModule[],
  here: IProjectMcpHere,
): IMcpPaletteCatalogEntry[] {
  const grouped = new Map<string, IPaletteAccumulator>();
  for (const mod of modules) {
    const ref = parseTileId(mod.module);
    if (!ref || ref.facet !== 'server') continue;
    const source = mcpPaletteSourceOf(here.providers, ref.pkg);
    for (const action of mod.actions) {
      const entry = buildToolEntry({ moduleId: mod.module, ref, source, action, here });
      if (!entry) continue;
      const groupKey = `${source}\0${ref.pkg}`;
      const existing = grouped.get(groupKey);
      if (existing) existing.tools.push(entry);
      else grouped.set(groupKey, { palette: ref.pkg, version: ref.version, source, tools: [entry] });
    }
  }
  return [...grouped.values()]
    .map((group): IMcpPaletteCatalogEntry => {
      const tools = group.tools.sort((a, b) => a.name.localeCompare(b.name) || a.actionKey.localeCompare(b.actionKey));
      const distributionDisabled = here.disabledDistributions.includes(group.palette);
      const enabled = !isMcpPaletteDisabled({
        palette: group.palette,
        source: group.source,
        disabledDistributions: [],
        disabledExtensions: here.disabledExtensions,
        mcpOverrides: here.mcpOverrides,
      });
      const cap = aggregatePaletteStatus(tools);
      return {
        palette: group.palette,
        version: group.version,
        source: group.source,
        external: group.source.startsWith('ext/'),
        builtin: group.palette === BUILTIN_PALETTE,
        enabled,
        distributionDisabled,
        capabilityStatus: cap.status,
        missingCapabilities: cap.missing,
        tools,
      };
    })
    .sort((a, b) => Number(b.builtin) - Number(a.builtin) || a.palette.localeCompare(b.palette) || a.source.localeCompare(b.source));
}
