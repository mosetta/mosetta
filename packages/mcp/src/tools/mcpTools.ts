import type { IPerson } from '@mosetta/tenancy';
import type { IMcpTool } from '../protocol/mcp';
import { McpAssetToolset, McpCatalogToolset, McpMediaToolset, McpScoutToolset } from './mcpAssetToolset';
import { McpDraftToolset } from './mcpDraftToolset';
import { McpPageToolset } from './mcpPageToolset';
import {
  McpSiteCaller,
  editorContentModuleOf,
  latestEditorContent,
  meantArgs,
  siteCaller,
} from './mcpSiteCaller';
import type {
  ICatalogEntry,
  IListedPage,
  IPreviewLinkOptions,
  ISiteCallOptions,
  ISiteReach,
  TSiteCall,
} from './mcpSiteCaller';
import type { TContentKind, TToolArgs } from './mcpToolSchemas';

export { SERVER_INSTRUCTIONS } from '../protocol/mcpInstructions';
export {
  McpAssetToolset,
  McpCatalogToolset,
  McpDraftToolset,
  McpMediaToolset,
  McpPageToolset,
  McpScoutToolset,
  McpSiteCaller,
  editorContentModuleOf,
  latestEditorContent,
  meantArgs,
  siteCaller,
};
export type {
  ICatalogEntry,
  IListedPage,
  IPreviewLinkOptions,
  ISiteCallOptions,
  ISiteReach,
  TContentKind,
  TSiteCall,
  TToolArgs,
};

/**
 * Composes Mosetta's page/draft and catalog/media/scout MCP toolsets bound to one
 * authenticated site caller, normalizing optional blank/null arguments at entry.
 */
export class McpContentToolset {
  private readonly pages: McpPageToolset;

  private readonly assets: McpAssetToolset;

  constructor(site: McpSiteCaller) {
    this.pages = new McpPageToolset(site);
    this.assets = new McpAssetToolset(site);
  }

  static forReach(
    reach: ISiteReach,
    caller: IPerson,
    credentials: Readonly<Record<string, string>>,
  ): McpContentToolset {
    return new McpContentToolset(new McpSiteCaller(reach, caller, credentials));
  }

  tools(): IMcpTool[] {
    return [...this.assets.tools(), ...this.pages.tools()].map((tool) => ({
      ...tool,
      call: (args: TToolArgs) => tool.call(McpSiteCaller.meantArgs(args)),
    }));
  }
}

/** @deprecated Use `McpContentToolset.forReach(reach, caller, credentials).tools()` instead. */
export function contentTools(
  reach: ISiteReach,
  caller: IPerson,
  credentials: Readonly<Record<string, string>>,
): IMcpTool[] {
  return McpContentToolset.forReach(reach, caller, credentials).tools();
}
