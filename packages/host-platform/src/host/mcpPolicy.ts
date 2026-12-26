import type { IDisabledExtension } from '@mosetta/core/internal';
import { PRIMARY_TILE_HOST, tileHostOf } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import type { IProjectMcpOverride } from '@mosetta/tenancy';

export interface IMcpPaletteFilterInput {
  readonly palette: string;
  readonly source: string;
  readonly disabledDistributions?: readonly string[];
  readonly disabledExtensions?: readonly IDisabledExtension[];
  readonly mcpOverrides?: readonly IProjectMcpOverride[];
}

export interface IMcpActionFilterInput extends IMcpPaletteFilterInput {
  readonly tile: string;
  readonly actionName: string;
}

export interface IMcpOverrideState {
  readonly paletteEnabled: boolean;
  readonly actionEnabled: boolean;
}

/** Stable cross-version action key stored in `project_mcp_overrides` (`<tile>.<action>`). */
export function mcpActionKeyOf(tile: string, actionName: string): string {
  return `${tile}.${actionName}`;
}

/** Resolves the private-code tile host source owning `palette` on this project, defaulting to `host`. */
export function mcpPaletteSourceOf(providers: readonly IStoreConnector[], palette: string): string {
  const provider = providers.find((entry) => entry.store === 'private-code' && entry.palettes?.includes(palette));
  return provider ? tileHostOf(provider) : PRIMARY_TILE_HOST;
}

function matchesSource(overrideSource: string | undefined, targetSource: string): boolean {
  return !overrideSource || overrideSource === targetSource;
}

function findOverride(
  overrides: readonly IProjectMcpOverride[] | undefined,
  options: { readonly palette: string; readonly source: string; readonly actionKey: string },
): IProjectMcpOverride | undefined {
  if (!overrides?.length) return undefined;
  const exact = overrides.find((item) => item.palette === options.palette
    && item.actionKey === options.actionKey
    && item.source === options.source);
  if (exact) return exact;
  return overrides.find((item) => item.palette === options.palette
    && item.actionKey === options.actionKey
    && matchesSource(item.source, options.source));
}

function extensionPointDisabled(
  disabledExtensions: readonly IDisabledExtension[] | undefined,
  palette: string,
  source: string,
): boolean {
  return disabledExtensions?.some((item) => item.palette === palette
    && item.kind === 'point'
    && item.name === 'mosetta.mcp-tools'
    && matchesSource(item.source, source)) ?? false;
}

/** Computes explicit palette-level and action-level MCP toggle states (defaulting to enabled). */
export function mcpOverrideStateOf(input: IMcpActionFilterInput): IMcpOverrideState {
  const paletteOverride = findOverride(input.mcpOverrides, {
    palette: input.palette,
    source: input.source,
    actionKey: '',
  });
  const actionOverride = findOverride(input.mcpOverrides, {
    palette: input.palette,
    source: input.source,
    actionKey: mcpActionKeyOf(input.tile, input.actionName),
  });
  const extOff = extensionPointDisabled(input.disabledExtensions, input.palette, input.source);
  const paletteEnabled = paletteOverride ? paletteOverride.enabled : !extOff;
  const actionEnabled = actionOverride ? actionOverride.enabled : true;
  return { paletteEnabled, actionEnabled };
}

/** Returns true when MCP exposure is turned off for the whole palette on this project. */
export function isMcpPaletteDisabled(input: IMcpPaletteFilterInput): boolean {
  if (input.disabledDistributions?.includes(input.palette)) return true;
  const paletteOverride = findOverride(input.mcpOverrides, {
    palette: input.palette,
    source: input.source,
    actionKey: '',
  });
  if (paletteOverride) return !paletteOverride.enabled;
  return extensionPointDisabled(input.disabledExtensions, input.palette, input.source);
}

/** Returns true when MCP exposure is disabled either at palette level or for this specific ServerAction. */
export function isMcpActionDisabled(input: IMcpActionFilterInput): boolean {
  if (isMcpPaletteDisabled(input)) return true;
  const actionOverride = findOverride(input.mcpOverrides, {
    palette: input.palette,
    source: input.source,
    actionKey: mcpActionKeyOf(input.tile, input.actionName),
  });
  return actionOverride ? !actionOverride.enabled : false;
}
