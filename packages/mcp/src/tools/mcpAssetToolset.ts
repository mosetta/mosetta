import type { IMcpTool } from '../protocol/mcp';
import { McpCatalogToolset } from './mcpCatalogToolset';
import { McpMediaToolset } from './mcpMediaToolset';
import { McpScoutToolset } from './mcpScoutToolset';
import type { McpSiteCaller } from './mcpSiteCaller';

export { McpCatalogToolset, McpMediaToolset, McpScoutToolset };

/**
 * Composes site catalog, media staging/upload, preview sharing, and web-scout MCP toolsets
 * over one authenticated `McpSiteCaller`.
 */
export class McpAssetToolset {
  private readonly catalog: McpCatalogToolset;

  private readonly media: McpMediaToolset;

  private readonly scout: McpScoutToolset;

  constructor(site: McpSiteCaller) {
    this.catalog = new McpCatalogToolset(site);
    this.media = new McpMediaToolset(site);
    this.scout = new McpScoutToolset(site, this.media);
  }

  tools(): IMcpTool[] {
    return [
      ...this.catalog.tools(),
      ...this.media.tools(),
      ...this.scout.tools(),
    ];
  }
}
