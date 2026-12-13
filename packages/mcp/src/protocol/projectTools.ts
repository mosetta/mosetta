import { IdentityError } from '@mosetta/identity';
import type { IMcpTool } from './mcpServer';

export interface IMcpCatalog {
  readonly tools: readonly IMcpTool[];
  readonly palettes: { singleSite(): Promise<string | null>; tools(site: string): Promise<readonly IMcpTool[]> };
}

type TParams = Readonly<Record<string, unknown>>;

/** Project endpoints bind a single site. The shared API also accepts params.site for discovery. */
export class ProjectTools {
  constructor(private readonly catalog: IMcpCatalog, private readonly bound: string | null) {}

  async resolve(method: string, params: TParams): Promise<readonly IMcpTool[]> {
    const { tools, palettes } = this.catalog;
    if (method !== 'tools/list' && method !== 'tools/call') return tools;
    if (method === 'tools/call' && tools.some((tool) => tool.name === params.name)) return tools;
    const args = params.arguments as TParams | undefined;
    const site = await this.selectedSite(method, params, args);
    if (!site) return tools;
    const available = this.uniqueTools(await palettes.tools(site));
    if (method === 'tools/call' && !available.some((tool) => tool.name === params.name)) throw new IdentityError('FORBIDDEN');
    if (!this.bound && !params.site && method === 'tools/call' && args) {
      const { site: _site, ...input } = args;
      return available.map((tool) => ({ ...tool, call: () => tool.call(input) }));
    }
    return [...tools, ...available];
  }

  private async selectedSite(method: string, params: TParams, args?: TParams): Promise<string | null> {
    const site = this.bound ?? params.site ?? (method === 'tools/call' ? args?.site : undefined);
    if (site === undefined) {
      const selected = await this.catalog.palettes.singleSite();
      if (!selected && method === 'tools/call') throw new IdentityError('FORBIDDEN');
      return selected;
    }
    if (typeof site !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(site)
      || (params.site !== undefined && params.site !== site)) throw new IdentityError('FORBIDDEN');
    return site;
  }

  private uniqueTools(extra: readonly IMcpTool[]): readonly IMcpTool[] {
    const { tools } = this.catalog;
    const reserved = new Set(tools.map((tool) => tool.name));
    const unique = new Map<string, IMcpTool>();
    for (const tool of extra) {
      if (unique.has(tool.name)) reserved.add(tool.name);
      unique.set(tool.name, tool);
    }
    return [...unique.values()].filter((tool) => !reserved.has(tool.name));
  }
}
