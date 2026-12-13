/**
 * @doc Model Context Protocol server
 *
 * Portable MCP server implementation exposing Mosetta site, content, media, catalog, and palette
 * code tools over the streamable HTTP `/mcp` endpoint (`MCP_PATH`). Access is secured by OAuth 2.1
 * with PKCE and bounded by the intersection of the signed-in user's permissions and the program's
 * granted permission ceiling.
 *
 * A single-site credential discovers that project's palette actions automatically. For multi-site
 * credentials use `/mcp?site=<subdomain>` or select `params.site` on tools/list and tools/call.
 * The site checks action grants on every call, including calls made after a grant was revoked.
 *
 * Content tools enforce draft-only mutations (`create_draft`, `edit_draft`, `save_draft`) so
 * assistants never modify live pages directly; `publish_page` validates block settings against the
 * site's catalog schemas before publishing. Binary uploads follow the 3-stage managed media
 * pipeline (issue ticket, verify bytes and SHA-256 on completion, publish to CDN).
 */
export { McpProtocolError, McpToolError } from './errors';
export type { IMcpProtocolErrorOptions, TMcpProtocolErrorCode } from './errors';
export {
  MCP_PATH,
  MCP_PROTOCOL_VERSIONS,
  McpProtocolServer,
  McpToolPictures,
  PICTURES,
} from './protocol/mcp';
export type {
  IMcpRpcAnswer,
  IMcpServer,
  IMcpTool,
  IMcpToolAnnotations,
  IMcpToolResult,
  IToolPicture,
  TMcpRpcId,
  TMcpToolContent,
} from './protocol/mcp';
export { SERVER_INSTRUCTIONS } from './protocol/mcpInstructions';
export {
  McpAssetToolset,
  McpCatalogToolset,
  McpContentToolset,
  McpDraftToolset,
  McpMediaToolset,
  McpPageToolset,
  McpScoutToolset,
  McpSiteCaller,
  McpUpgradeToolset,
} from './tools/mcpTools';
export type {
  ICatalogEntry,
  IListedPage,
  IPreviewLinkOptions,
  ISiteCallOptions,
  ISiteReach,
  TContentKind,
  TSiteCall,
  TToolArgs,
} from './tools/mcpTools';
export {
  CODE_INSTRUCTIONS,
  CODE_TOOL_NAMES,
  DEFAULT_NPM_REGISTRY,
  McpCodeEditToolset,
  McpCodeToolset,
  McpPaletteClient,
  McpTextEditor,
} from './tools/mcpCode';
export type {
  ICodeReach,
  INumberedText,
  IPaletteSources,
  ISearchFilesOptions,
  ISearchFilesResult,
  ITextEdit,
} from './tools/mcpCode';
export {
  MEMORY_INSTRUCTIONS,
  McpMemoryToolset,
} from './tools/mcpMemory';
export { McpPaletteToolset } from './tools/mcpPaletteToolset';
export {
  EDIT_NOTES_DESCRIPTION,
  EDIT_NOTES_SCHEMA,
  McpNotesToolset,
} from './tools/notesTools';
